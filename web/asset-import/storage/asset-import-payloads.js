import {opfsDirectory} from "../../shared/io.js";
import {assetMatches, writeAssetBlob, writeAssetSource} from "../../storage/asset-blob.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {recordStagedImportItems} from "./asset-import-records.js";

const PAYLOAD_ROOT = ["cache", "temp", "asset_import"];
const PAYLOAD = "payload";

function checkedImportId(importId) {
  if (!Number.isSafeInteger(importId) || importId < 1) throw new Error("不正な素材取込IDです。");
  return String(importId);
}

export function importPayloadPath(importId) {
  return "./" + [...PAYLOAD_ROOT, checkedImportId(importId), PAYLOAD].join("/");
}

export async function readImportPayload(item) {
  const {file} = await verifiedPayloadHandle(item);
  return {name:item.original_filename, size:file.size, slice:file.slice.bind(file)};
}

export async function verifiedPayloadHandle(item) {
  const directory = await opfsDirectory([...PAYLOAD_ROOT, checkedImportId(item.import_id)]);
  const handle = await directory.getFileHandle(PAYLOAD);
  const file = await handle.getFile();
  if (!await assetMatches(file, item.size_bytes, item.content_sha256))
    throw Object.assign(new Error("配置待ちの素材が検証記録と一致しません。"), {supportCode:"ASSET_PAYLOAD_INVALID"});
  return {handle, file};
}

export async function restoreImportPayload(item, file) {
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)], true);
  await writeAssetBlob(directory, PAYLOAD, file);
  await verifiedPayloadHandle(item);
}

export async function removeCommittedPayload(item) {
  try {
    await readImportPayload(item);
  } catch (error) {
    if (error.name === "NotFoundError") return;
    // Keep damaged input at its original path as evidence. The committed
    // destinations are verified independently before recovery is released.
    if (error.supportCode === "ASSET_PAYLOAD_INVALID") return;
    throw error;
  }
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)]);
  await removeIfPresent(directory, PAYLOAD);
}

async function removeIfPresent(directory, name) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

async function stageOne(item, source, signal, paths, validatedSha256) {
  if (source.name !== item.original_filename || source.size !== item.size_bytes)
    throw Object.assign(new Error("登録時と素材の名前またはサイズが異なります。"),
      {supportCode:"ASSET_IMPORT_SOURCE_UNAVAILABLE"});
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)], true);
  const extension = item.original_filename.split(".").at(-1);
  try {
    const handle = await directory.getFileHandle(PAYLOAD, {create: true});
    const sha256 = await writeAssetSource(handle, source, signal);
    if (item.content_sha256 !== null && item.content_sha256 !== sha256)
      throw new Error("再選択した素材が取込時の検証記録と一致しません。");
    if (validatedSha256 !== undefined && validatedSha256 !== sha256)
      throw Object.assign(new Error("確認後に素材の内容が変わりました。"),
        {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
    const snapshot = await handle.getFile();
    if (!await assetMatches(snapshot, item.size_bytes, sha256, signal))
      throw new Error("配置待ち素材の一時保存が一致しません。");
    if (validatedSha256 === undefined)
      await validateImportFormat(snapshot, extension, paths ?? [item.original_filename]);
    return {importId:item.import_id, state:"ready", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      await removeIfPresent(directory, PAYLOAD);
    } catch (cleanupError) {
      throw Object.assign(new AggregateError([error, cleanupError], "配置待ちの一時保存を解除できません。"),
        {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
    }
    throw error;
  }
}

// The import Controller holds the asset locks. Tickets cover the entire stage batch.
export async function stageImportPayloads(job, entries, signal) {
  const operationId = await allocateLocalId("operation_id");
  const paths = entries.map(({item}) => importPayloadPath(item.import_id));
  const outcomes = [];
  let stopped;
  await trackDestinationWrites(operationId, paths, async () => {
    for (const {item, source} of entries) {
      if (signal.aborted) break;
      try {
        const file = source.openDirect ? source.openDirect() : await source.useFile(file => file);
        outcomes.push(await stageOne(item, file, signal, source.destinationPaths, source.validatedSha256));
      } catch (error) {
        if (error.ioStopUnconfirmed || error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
        if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE") {
          stopped = error;
          break;
        }
        outcomes.push({importId:item.import_id, state:"failed", reason:error.supportCode ?? "ASSET_IMPORT_FAILED", error});
      }
    }
  }, job);
  if (outcomes.length) await recordStagedImportItems(job, outcomes);
  return {outcomes, stopped};
}
