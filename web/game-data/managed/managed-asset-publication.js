import {fail, ok, opfsDirectory, readFileIfPresent, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {assetMatches, writeAssetBlob} from "../../storage/asset-blob.js";
import {sameAssetSource} from "../catalog/asset-source.js";
import {managedAssetInventory, managedAssetMarker, MATERIALIZING} from "./managed-asset-paths.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../../storage/asset-writer-state.js";

async function destinationFile(path) {
  return readOpfsFileIfPresent(path.slice(2).split("/"));
}

export function sameInventory(left, right) {
  return left?.revision === right.revision && sameAssetSource(left.source, right.source);
}

async function matches(entry, file) {
  return !!file && await assetMatches(file, entry.size_bytes, entry.sha256);
}

function collision(path) {
  return {...fail("配布データの保存先に別のファイルがあります。現在のデータを保持しました。"),
    path, kind:"storage_conflict", code:"MANAGED_ASSET_DESTINATION_CONFLICT"};
}

function stageMismatch(path) {
  return {...fail("検証済みの一時ファイルを読み戻せませんでした。"),
    path, kind:"corrupt", code:"MANAGED_ASSET_STAGE_MISMATCH"};
}

function staticOwned(entry) {
  return ["scene_json", "fallback_asset"].includes(entry.kind) || entry.path === "./assets/scene/scene_index.json";
}

export async function inspectManagedRevision(control, entries) {
  const active = await managedAssetMarker(control, "candidate.json");
  const inventory = active ? await managedAssetInventory(active) : null;
  const unavailable = new Set(active?.unavailable);
  const owned = new Map(active?.materialized === true ? inventory.entries
    .filter(entry => !unavailable.has(entry.path)).map(entry => [entry.path, entry]) : []);
  const created = [];
  const replaced = [];
  for (const entry of entries) {
    const current = await destinationFile(entry.path);
    if (!current) {
      created.push(entry.path);
      continue;
    }
    if (staticOwned(entry) && await matches(entry, current)) continue;
    const previous = owned.get(entry.path);
    if (!previous) {
      return collision(entry.path);
    }
    if (!await matches(previous, current)) return collision(entry.path);
    if (previous.sha256 === entry.sha256 && previous.size_bytes === entry.size_bytes) continue;
    if (!await matches(previous, await readFileIfPresent(inventory.directory, previous.sha256)))
      return {...stageMismatch(entry.path), code:"MANAGED_ASSET_ROLLBACK_SOURCE_INVALID"};
    replaced.push(entry.path);
  }
  return ok({active, created, replaced});
}

export async function replaceVerifiedAssets(control, marker) {
  await recoverManagedRevision(control);
  if (await managedAssetMarker(control, MATERIALIZING))
    return fail("中断した配布データ操作が残っています。");
  const next = await managedAssetInventory(marker);
  const verified = await managedAssetMarker(next.directory, "update-journal.json");
  if (verified?.stage !== "verified" || verified.manifest_sha256 !== marker.revision ||
      verified.target_identity?.unit !== "game_assets_candidate" ||
      !sameInventory({revision:verified.manifest_sha256, source:verified.target_identity.source}, marker))
    return fail("切り替え対象の配布データが検証済みではありません。");
  const inspected = await inspectManagedRevision(control, next.entries);
  if (!inspected.ok) return inspected;
  const {active, created, replaced} = inspected.value;
  if (!active || sameInventory(active, marker) || marker.unavailable?.length !== 0)
    return fail("切り替える配布データを確認できませんでした。");
  const paths = new Set([...created, ...replaced]);
  const entries = next.entries.filter(entry => paths.has(entry.path));
  for (const entry of entries) {
    if (!await matches(entry, await readFileIfPresent(next.directory, entry.sha256))) return stageMismatch(entry.path);
  }
  const operationId = await allocateLocalId("operation_id");
  const journal = {...marker, operation_id:operationId, previous:active, created_paths:created, replaced_paths:replaced};
  await writeFile(control, MATERIALIZING, JSON.stringify(journal));
  try {
    const written = await trackDestinationWrites(operationId, [...paths], () => materialize(next.directory, entries));
    if (!written.ok) {
      await recoverManagedRevision(control);
      return written;
    }
    await writeFile(control, "candidate.json", JSON.stringify({...marker, materialized:true}));
  } catch (error) {
    await recoverManagedRevision(control);
    throw error;
  }
  await control.removeEntry(MATERIALIZING);
  return ok(null);
}

export async function recoverManagedRevision(control) {
  const pending = await managedAssetMarker(control, MATERIALIZING);
  if (!pending?.previous) return;
  await verifyAssetWriterStopped();
  const active = await managedAssetMarker(control, "candidate.json");
  if (!active) throw new Error("配布データの確定記録が見つかりません。");
  if (!sameInventory(active, pending)) {
    if (!sameInventory(active, pending.previous)) throw new Error("配布データの確定記録が一致しません。");
    await restoreManagedFiles(active, pending);
  }
  await control.removeEntry(MATERIALIZING);
}

async function restoreManagedFiles(active, pending) {
  const previous = await managedAssetInventory(active);
  const next = await managedAssetInventory(pending);
  const oldByPath = new Map(previous.entries.map(entry => [entry.path, entry]));
  const newByPath = new Map(next.entries.map(entry => [entry.path, entry]));
  if (!Array.isArray(pending.created_paths) || !Array.isArray(pending.replaced_paths))
    throw new Error("配布データの復元記録が不正です。");
  const paths = [...pending.created_paths, ...pending.replaced_paths];
  if (new Set(paths).size !== paths.length || paths.some(path => !newByPath.has(path)) ||
      pending.replaced_paths.some(path => !oldByPath.has(path) || active.unavailable.includes(path)))
    throw new Error("配布データの復元対象が一致しません。");
  const restore = [];
  const remove = [];
  for (const path of pending.replaced_paths) {
    const current = await destinationFile(path);
    const old = oldByPath.get(path);
    if (await matches(old, current)) continue;
    if (!await matches(newByPath.get(path), current) ||
        !await matches(old, await readFileIfPresent(previous.directory, old.sha256))) throw new Error(collision(path).error);
    restore.push(old);
  }
  for (const path of pending.created_paths) {
    const current = await destinationFile(path);
    if (!current) continue;
    if (current.size !== 0 && !await matches(newByPath.get(path), current)) throw new Error(collision(path).error);
    remove.push(path);
  }
  if (!restore.length && !remove.length) return;
  const id = await allocateLocalId("operation_id");
  await trackDestinationWrites(id, [...restore.map(entry => entry.path), ...remove], async () => {
    const restored = await materialize(previous.directory, restore);
    if (!restored.ok) throw new Error(restored.error);
    for (const path of remove) {
      const parts = path.slice(2).split("/");
      const directory = await opfsDirectory(parts.slice(0, -1));
      await directory.removeEntry(parts.at(-1));
    }
  });
}

export async function publishVerifiedAssets(control, stage, marker, entries) {
  const active = await managedAssetMarker(control, "candidate.json");
  const pending = await managedAssetMarker(control, MATERIALIZING);
  if ((active && !sameInventory(active, marker)) || (pending && !sameInventory(pending, marker)))
    return {...fail("保存済みの配布データの切り替えを保留しました。"),
      kind:"deferred", code:"MANAGED_ASSET_UPDATE_DEFERRED"};
  const declared = new Set(entries.map(entry => entry.path));
  const recordedPaths = pending?.created_paths ?? [];
  if (!Array.isArray(recordedPaths) || new Set(recordedPaths).size !== recordedPaths.length ||
      recordedPaths.some(path => !declared.has(path)))
    return {...fail("中断した配布データの保存記録を確認できませんでした。"), code:"MANAGED_ASSET_INSTALL_RECORD_INVALID"};
  const previouslyAbsent = new Set(recordedPaths);
  const previouslyUnavailable = new Set(active?.unavailable ?? []);
  const unavailable = new Set(marker.unavailable);
  const write = [];
  for (const entry of entries) {
    if (unavailable.has(entry.path)) continue;
    const current = await destinationFile(entry.path);
    if (!current || (current.size === 0 && entry.size_bytes !== 0 && previouslyAbsent.has(entry.path))) {
      write.push(entry);
      previouslyAbsent.add(entry.path);
      continue;
    }
    const activeOwned = active?.materialized === true && !previouslyUnavailable.has(entry.path);
    if (!activeOwned && !staticOwned(entry) && !previouslyAbsent.has(entry.path)) return collision(entry.path);
    if (!await matches(entry, current)) {
      if (!activeOwned) return collision(entry.path);
      write.push(entry);
    }
  }
  if (write.length) {
    const verifiedSizes = new Map();
    for (const entry of write) {
      if (verifiedSizes.get(entry.sha256) === entry.size_bytes) continue;
      if (!await matches(entry, await readFileIfPresent(stage, entry.sha256))) return stageMismatch(entry.path);
      verifiedSizes.set(entry.sha256, entry.size_bytes);
    }
    const operationId = await allocateLocalId("operation_id");
    await writeFile(control, MATERIALIZING, JSON.stringify({...marker, operation_id:operationId,
      created_paths:[...previouslyAbsent].sort()}));
    const written = await trackDestinationWrites(operationId, write.map(entry => entry.path),
      () => materialize(stage, write));
    if (!written.ok) return written;
  }
  await writeFile(control, "candidate.json", JSON.stringify({...marker, materialized:true}));
  if (pending || write.length) await control.removeEntry(MATERIALIZING);
  return ok(null);
}

async function materialize(stage, entries) {
  for (const entry of entries) {
    const staged = await readFileIfPresent(stage, entry.sha256);
    if (!staged || staged.size !== entry.size_bytes) return stageMismatch(entry.path);
    const parts = entry.path.slice(2).split("/");
    const directory = await opfsDirectory(parts.slice(0, -1), true);
    try {
      await writeAssetBlob(directory, parts.at(-1), staged, undefined, entry.sha256);
    } catch (error) {
      if (error.supportCode === "ASSET_WRITE_HASH_MISMATCH") return stageMismatch(entry.path);
      throw error;
    }
    if (!await matches(entry, await destinationFile(entry.path))) return collision(entry.path);
  }
  return ok(null);
}
