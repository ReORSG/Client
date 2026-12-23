import {assetPolicy} from "../../shared/io.js";
import {assetHash, writeAssetBlob} from "../../storage/asset-blob.js";
import {readDestination, restoreMissingCommittedPath, verifyPrevious, verifyRetainedPath} from "./asset-direct-placement-files.js";
import {pendingImportBatches, readBatchRepairs, readDirectRecoveryItems, storeBatchRepair} from "../storage/asset-import-batches.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {importPayloadPath, verifiedPayloadHandle} from "../storage/asset-import-payloads.js";
import {trackDestinationWrites, verifyBatchWriterStopped} from "../../storage/asset-writer-state.js";
import {checkRecoveryDictionary} from "./recovery-dictionary.js";
import {allocateLocalId} from "../../storage/offline-store.js";

function repairInventory(plans) {
  const inventory = assetPolicy("assetRepairRecoveryInventory",
    plans.map(({scope_import_id, phase}) => ({scope_import_id, phase})));
  if (!inventory.ok) throw new Error(inventory.error);
  const {first, pending, conflict} = inventory.value;
  const existingByItem = new Map(first.map(index => [plans[index].scope_import_id, plans[index]]));
  return {existingByItem, pending:pending === null ? null : plans[pending], conflict};
}

async function planCommittedRepairs(batch, items, existingByItem, provided = null) {
  const repairs = [];
  let unresolved = null;
  for (const [index, item] of items.entries()) {
    const plan = batch.items[index];
    const successful = ["new_saved", "overwritten", "identical"].includes(item.result);
    const extension = item.original_filename.split(".").at(-1);
    const missing = [];
    const damaged = new Map();
    const saved = existingByItem.get(item.import_id);
    const offered = provided?.size === item.size_bytes && provided.sha256 === item.content_sha256;
    let sourcePath;
    for (const entry of plan.entries) {
      const path = entry.destination_path;
      const destination = await readDestination(path);
      if (!successful) {
        if (entry.previous_existed) await verifyPrevious(entry);
        else if (destination) throw new Error("確定対象外の保存先に素材が残っています。");
        continue;
      }
      if (!destination) {
        missing.push(path);
        continue;
      }
      const file = await destination.handle.getFile();
      const sha256 = await assetHash(file);
      if (file.size !== item.size_bytes || sha256 !== item.content_sha256) {
        const planned = saved?.phase === "prepared" && saved.entries.some(entry =>
          entry.path === path && entry.expected_before_sha256 === sha256 && entry.source_path !== null);
        if (planned || !saved) {
          damaged.set(path, sha256);
          continue;
        }
        throw Object.assign(new Error("確定済みの素材が配置記録と一致しません: " + path),
          {reason:"committed_hash_mismatch"});
      }
      await validateImportFormat(file, extension);
      sourcePath ??= path;
    }
    const paths = [...missing, ...damaged.keys()];
    if (!paths.length) continue;
    if (saved?.phase === "committed")
      throw new Error("確定した素材修復の保存先が欠落しています。");
    if (saved?.phase === "prepared") {
      repairs.push({paths, damaged, plan, item});
      continue;
    }
    if (!sourcePath && plan.mode === "payload") {
      try {
        const payload = (await verifiedPayloadHandle(item)).file;
        await validateImportFormat(payload, extension);
        sourcePath = importPayloadPath(item.import_id);
      } catch (error) {
        if (error.name !== "NotFoundError" && error.supportCode !== "ASSET_PAYLOAD_INVALID") throw error;
      }
    }
    if (!sourcePath && offered) {
      repairs.push({paths, damaged, sourcePath:null, plan, item});
      continue;
    }
    if (!sourcePath) {
      const details = paths.map(path => `${path}（${damaged.has(path) ? "内容不一致" : "欠落"}）`);
      unresolved ??= Object.assign(new Error([
        `「${item.original_filename}」を復元する正常なコピーがありません。`,
        ...details,
        "元の素材をファイル、フォルダー、またはZIPから選んで修復してください。",
      ].join("\n")),
        {reason:damaged.size ? "committed_hash_mismatch" : "committed_missing"});
      continue;
    }
    repairs.push({paths, damaged, sourcePath, plan, item});
  }
  return {repairs, unresolved};
}

async function committedRepairPlan(batch, repair, repairId = null, confirmedAt = null) {
  const planned = assetPolicy("committedAssetRepairPlan", {
    repair_id:repairId ?? await allocateLocalId("operation_id"),
    operation_id:batch.operation_id,
    scope_import_id:repair.item.import_id,
    confirmed_at:confirmedAt,
    source_path:repair.sourcePath,
    affected:Object.fromEntries(repair.paths.map(path => [path, repair.damaged.get(path) ?? null])),
  }, repair.plan.entries);
  if (!planned.ok) throw new Error(planned.error);
  return storeBatchRepair(batch, planned.value);
}

function repairPayloadPath(repairId) {
  return `./cache/temp/asset_repair/${repairId}/payload`;
}

// Called with both asset locks held and the previous writer stopped.
export async function prepareProvidedAssetRepair(sceneAssets, file, confirmReplace, skipUnmatched = false) {
  const provided = {size:file.size, sha256:await assetHash(file)};
  const matches = [];
  for (const batch of await pendingImportBatches()) {
    if (batch.phase !== "committed") continue;
    const items = await readDirectRecoveryItems(batch);
    const existing = await readBatchRepairs(batch);
    const {existingByItem, pending} = repairInventory(existing);
    if (pending) continue;
    await checkRecoveryDictionary(sceneAssets, batch, items);
    const {repairs} = await planCommittedRepairs(batch, items, existingByItem, provided);
    for (const repair of repairs) {
      if (repair.sourcePath === null && !existingByItem.has(repair.item.import_id))
        matches.push({batch, repair});
    }
  }
  if (!matches.length && skipUnmatched) return false;
  if (matches.length !== 1) throw new Error(matches.length
    ? "このファイルが一致する修復対象が複数あります。"
    : "選んだファイルのサイズ・SHA-256と一致する復元対象がありません。");
  const [{batch, repair}] = matches;
  const writerPaths = batch.items.flatMap(plan => [
    ...plan.entries.filter(entry => entry.write_required).map(entry => entry.destination_path),
    ...(plan.native_move ? [importPayloadPath(plan.import_id)] : []),
  ]);
  await verifyBatchWriterStopped(batch, writerPaths);
  await validateImportFormat(file, repair.item.original_filename.split(".").at(-1));
  if (repair.damaged.size && !await confirmReplace?.({name:repair.item.original_filename, paths:repair.paths,
    damaged:[...repair.damaged.keys()], sha256:provided.sha256}))
    throw new Error("破損した素材の修復は承認されませんでした。");
  const repairId = await allocateLocalId("operation_id");
  repair.sourcePath = repairPayloadPath(repairId);
  const path = repair.sourcePath;
  await trackDestinationWrites(batch.operation_id, [...writerPaths, path],
    () => restoreMissingCommittedPath(path, {source:file, ...provided}), batch);
  await committedRepairPlan(batch, repair, repairId, Date.now());
  return true;
}

export async function recoverCommittedRepairs(batch, items, writerPaths) {
  const existing = await readBatchRepairs(batch);
  const {existingByItem, pending, conflict} = repairInventory(existing);
  if (conflict)
    throw new Error("同じ素材操作に競合する修復記録があります。");
  const {repairs:needed, unresolved} = await planCommittedRepairs(batch, items, existingByItem);
  if (pending) {
    if (pending.phase !== "prepared" || pending.action !== "repair")
      throw new Error("既存の素材修復を再開できません。");
    const index = needed.findIndex(repair => repair.item.import_id === pending.scope_import_id);
    if (index === -1) await storeBatchRepair(batch, {...pending, phase:"committed"}, pending);
    else if (index > 0) needed.unshift(...needed.splice(index, 1));
  }
  for (const repair of needed) {
    const prior = existingByItem.get(repair.item.import_id);
    await verifyBatchWriterStopped(batch, writerPaths);
    const plan = prior ?? await committedRepairPlan(batch, repair);
    const entries = plan.entries.filter(entry => repair.paths.includes(entry.path));
    const evidence = entries.flatMap(entry => entry.expected_before_sha256 ? [repairEvidencePath(plan, entry)] : []);
    await trackDestinationWrites(batch.operation_id, [...writerPaths, ...repair.paths, ...evidence], async () => {
      for (const entry of entries) {
        const {path, source_path:sourcePath} = entry;
        const source = sourcePath && await readDestination(sourcePath);
        const file = await source?.handle.getFile();
        if (file?.size !== repair.item.size_bytes || await assetHash(file) !== repair.item.content_sha256)
          throw new Error("修復計画の入力を確認できません: " + path);
        await validateImportFormat(file, repair.item.original_filename.split(".").at(-1));
        const replacement = {source:file, sha256:repair.item.content_sha256, size:repair.item.size_bytes};
        if (entry.expected_before_sha256)
          await replaceDamagedCommittedPath(plan, entry, replacement);
        else await restoreMissingCommittedPath(path, replacement);
      }
    }, batch);
    await storeBatchRepair(batch, {...plan, phase:"committed"}, plan);
  }
  if (unresolved) throw unresolved;
  const completed = await readBatchRepairs(batch);
  const stagedPaths = completed.flatMap(plan => plan.confirmed_at === null ? [] : [repairPayloadPath(plan.repair_id)]);
  if (completed.length) await trackDestinationWrites(batch.operation_id, [...writerPaths, ...stagedPaths], async () => {
    for (const plan of completed) {
      for (const entry of plan.entries) {
        if (!entry.expected_before_sha256 || entry.expected_before_sha256 === entry.expected_after_sha256) continue;
        const path = repairEvidencePath(plan, entry);
        const evidence = await readDestination(path);
        if (!evidence || await assetHash(await evidence.handle.getFile()) !== entry.expected_before_sha256)
          throw new Error("退避した破損素材を確認できません: " + path);
      }
      if (plan.confirmed_at === null) continue;
      const path = repairPayloadPath(plan.repair_id);
      const payload = await readDestination(path);
      if (!payload) continue;
      const expected = plan.entries.find(entry => entry.source_path === path)?.expected_after_sha256;
      if (!expected || await assetHash(await payload.handle.getFile()) !== expected)
        throw new Error("修復用の素材を確認できません: " + path);
      await payload.directory.removeEntry(payload.name);
    }
  }, batch);
}

function repairEvidencePath(plan, entry) {
  return `./cache/temp/asset_repair/${plan.repair_id}/evidence/${plan.entries.indexOf(entry)}`;
}

async function replaceDamagedCommittedPath(plan, entry, replacement) {
  const target = await readDestination(entry.path);
  const damaged = await target?.handle.getFile();
  const path = repairEvidencePath(plan, entry);
  const evidence = await readDestination(path);
  const before = entry.expected_before_sha256;
  if (damaged && await assetHash(damaged) !== before)
    throw new Error("確認後に破損素材が変更されました: " + entry.path);
  if (!evidence) {
    if (!damaged) throw new Error("破損素材の退避を確認できません: " + entry.path);
    await restoreMissingCommittedPath(path, {source:damaged, sha256:before, size:damaged.size});
  } else if (await assetHash(await evidence.handle.getFile()) !== before) {
    throw new Error("退避した破損素材が確認時の内容と一致しません: " + path);
  }
  if (!target) {
    await restoreMissingCommittedPath(entry.path, replacement);
    return;
  }
  await writeAssetBlob(target.directory, target.name, replacement.source, undefined, replacement.sha256);
  await verifyRetainedPath(entry.path, replacement.size, replacement.sha256);
}
