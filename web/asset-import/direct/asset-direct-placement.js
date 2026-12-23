import {opfsDirectory} from "../../shared/io.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {assetHash, assetMatches, writeAssetSource} from "../../storage/asset-blob.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, pendingImportBatches,
  prepareDirectImportBatch, readDirectRecoveryItems,
  transitionPlannedImportBatch} from "../storage/asset-import-batches.js";
import {trackDestinationWrites, verifyBatchWriterStopped} from "../../storage/asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "../../game-data/managed/managed-asset-paths.js";
import {importPayloadPath, readImportPayload, verifiedPayloadHandle} from "../storage/asset-import-payloads.js";
import {backupPrevious, cleanPlacement, ensureMovePayload, exists, moveReadyPayload, readDestination, revertPath,
  verifyPrevious, verifyRetainedPath} from "./asset-direct-placement-files.js";
import {recoverCommittedRepairs} from "./asset-direct-placement-repair.js";
import {checkRecoveryDictionary} from "./recovery-dictionary.js";

export {prepareProvidedAssetRepair} from "./asset-direct-placement-repair.js";

function requireRecovery(cause, operationId = null) {
  const message = operationId === null ? "直接配置の耐久記録を確認してください。"
    : `素材操作 ${operationId} の復旧が必要です。 ${cause.message}`;
  return Object.assign(new Error(message, {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
    reason: cause.reason,
  });
}

async function placeOne(target, plan, signal, validatedFormat) {
  const {file} = target;
  const created = [];
  let sha256 = target.item.content_sha256;
  let formatVerified = validatedFormat && target.item.state === "ready";
  try {
    for (const entry of plan.entries) {
      const path = entry.destination_path;
      signal.throwIfAborted();
      if (!entry.write_required) {
        await verifyRetainedPath(path, file.size, sha256, signal);
        continue;
      }
      const parts = path.slice(2).split("/");
      const name = parts.pop();
      const directory = await opfsDirectory(parts, true);
      if (entry.previous_existed) await verifyPrevious(entry, signal);
      else if (await exists(directory, name))
        throw Object.assign(new Error("配置先が計画後に変更されました。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      created.push(entry);
      if (plan.native_move && await moveReadyPayload(target.item, entry, directory, name, signal)) continue;
      const handle = await directory.getFileHandle(name, {create: true});
      const written = await writeAssetSource(handle, file, signal);
      if (sha256 !== null && sha256 !== written)
        throw Object.assign(new Error("素材の内容が記録と一致しません。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      sha256 = written;
      const saved = await handle.getFile();
      if (!await assetMatches(saved, file.size, sha256, signal))
        throw new Error("配置した素材の読戻し検証に失敗しました。");
      if (!formatVerified) {
        await validateImportFormat(saved, file.name.split(".").at(-1), [path]);
        formatVerified = true;
      }
    }
    signal.throwIfAborted();
    return {result: created.some(entry => entry.previous_existed) ? "overwritten" :
      created.length ? "new_saved" : "identical", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      for (const entry of created) {
        if (plan.native_move) await ensureMovePayload(target.item, entry);
        await revertPath(entry);
      }
    } catch (restoreError) {
      if (restoreError.ioStopUnconfirmed) throw restoreError;
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE")
      return {result: null, stopped: error};
    return {result: "failed", reason: error.supportCode ?? "ASSET_IMPORT_FAILED", error};
  }
}

// The Controller holds the owner and I/O locks for the entire batch.
export async function placeDirectImportBatch({job, generationId, targets, signal, requireDictionary,
  validatedFormat = false}) {
  signal.throwIfAborted();
  await requireDictionary(generationId, targets);
  const managed = await managedAssetPathKeys();
  if (targets.some(target => target.paths.some(path => isManagedAssetPath(managed, path)) ||
      target.file.name !== target.item.original_filename || target.file.size !== target.item.size_bytes))
    throw new Error("直接配置の対象が計画と一致しません。");
  const changedPaths = [];
  const nativeMoves = new Set();
  for (const {paths, retainedPaths = [], replacements = [], item} of targets) {
    for (const path of paths) {
      if (retainedPaths.includes(path)) await verifyRetainedPath(path, item.size_bytes, item.content_sha256, signal);
      else {
        const replacement = replacements.find(([destination]) => destination === path);
        if (replacement) await verifyRetainedPath(path, replacement[2], replacement[1], signal);
        else if (await readDestination(path)) throw new Error("配置先に既存の素材があります。");
        changedPaths.push(path);
      }
    }
    if (item.state === "ready" && paths.length === 1 && !retainedPaths.length && !replacements.length &&
        typeof (await verifiedPayloadHandle(item)).handle.move === "function") nativeMoves.add(item.import_id);
  }
  const operationId = await allocateLocalId("operation_id");
  let batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, paths, retainedPaths, replacements, approvedAt, group}) =>
      ({importId: item.import_id, paths, retainedPaths, replacements, size: item.size_bytes, approvedAt, group,
        payloadHash: item.state === "ready" ? item.content_sha256 : null, nativeMove:nativeMoves.has(item.import_id)})),
  });
  const outcomes = [];
  let stopped;
  try {
    const backups = batch.items.flatMap(item => item.entries.filter(entry => entry.backup_path !== null));
    const write = async () => {
      if (batch.phase === "planned") {
        for (const entry of backups) await backupPrevious(entry, signal);
        batch = await transitionPlannedImportBatch(batch);
      }
      for (const [index, target] of targets.entries()) {
        const outcome = stopped || signal.aborted ? {result: null} :
          await placeOne(target, batch.items[index], signal, validatedFormat);
        stopped ??= outcome.stopped;
        outcomes.push({...outcome, importId: target.item.import_id});
      }
    };
    if (changedPaths.length) await trackDestinationWrites(operationId,
      [...changedPaths, ...backups.map(entry => entry.backup_path), ...[...nativeMoves].map(importPayloadPath)], write, job);
    else await write();
    await requireDictionary(generationId, targets);
    const committed = await commitDirectImportBatch(operationId, batch.attempt_id, outcomes);
    await cleanPlacement(committed, targets.map(target => target.item));
    await finishDirectImportBatch(committed);
    return {outcomes, stopped};
  } catch (error) {
    if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
    throw requireRecovery(error);
  }
}

// Called during startup only, with both asset locks held.
export async function recoverDirectImportBatches(sceneAssets) {
  for (let batch of await pendingImportBatches()) {
    try {
      const items = await readDirectRecoveryItems(batch);
      const written = batch.items.flatMap(item => item.entries.filter(entry => entry.write_required));
      const paths = written.map(entry => entry.destination_path);
      const native = new Map(batch.items.flatMap((plan, index) =>
        plan.native_move ? [[plan.entries[0].destination_path, items[index]]] : []));
      const nativePayloads = [...native.values()].map(item => importPayloadPath(item.import_id));
      await checkRecoveryDictionary(sceneAssets, batch, items);
      const destinations = new Map();
      for (const path of paths) {
        const destination = await readDestination(path);
        if (destination) destinations.set(path, destination);
      }
      const mutated = [];
      for (const entry of written) {
        const file = await destinations.get(entry.destination_path)?.handle.getFile();
        if (await assetHash(file) !== entry.previous_sha256) mutated.push(entry);
      }
      if (batch.phase === "planned" && mutated.length)
        throw new Error("準備前の素材配置先が変わりました。");
      if (mutated.length || items.some(item => ["new_saved", "overwritten"].includes(item.result)))
        await verifyBatchWriterStopped(batch, [...paths, ...nativePayloads]);
      if (batch.phase === "committed") {
        await recoverCommittedRepairs(batch, items, [...paths, ...nativePayloads]);
        await cleanPlacement(batch, items);
        await finishDirectImportBatch(batch, items);
      } else if (batch.phase === "prepared" || batch.phase === "planned") {
        for (const [index, plan] of batch.items.entries()) {
          if (plan.mode === "payload" && (!plan.native_move ||
              !mutated.some(entry => entry.destination_path === plan.entries[0].destination_path)))
            await readImportPayload(items[index]);
          for (const entry of plan.entries)
            if (!entry.write_required) await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
        }
        if (mutated.length) {
          const scopes = new Map(batch.items.flatMap(item => item.entries.map(entry => [entry, item.entries])));
          await trackDestinationWrites(batch.operation_id,
            [...paths, ...nativePayloads, ...written.map(entry => entry.backup_path).filter(Boolean)], async () => {
            for (const entry of mutated) {
              const source = native.get(entry.destination_path);
              if (source) await ensureMovePayload(source, entry);
              await revertPath(entry, scopes.get(entry));
            }
          }, batch);
        }
        if (batch.phase === "planned") batch = await transitionPlannedImportBatch(batch);
        const committed = await commitDirectImportBatch(batch.operation_id, batch.attempt_id,
          items.map(item => ({importId: item.import_id, result: null})));
        await cleanPlacement(committed, items);
        await finishDirectImportBatch(committed);
      } else {
        throw new Error("未対応の素材配置段階です。");
      }
    } catch (error) {
      if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
      throw requireRecovery(error, batch.operation_id);
    }
  }
}
