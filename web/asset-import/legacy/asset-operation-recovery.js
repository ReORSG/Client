import {importUnderWriterLock} from "./asset-import-file.js";
import {replaceImportedAsset} from "./asset-operation-replacement.js";
import {assetPolicy, opfsDirectory} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, deletionPolicy, offlineTransaction, withLocks} from "../../storage/offline-store.js";
import {confirmedImport, importReceipt, replacesExistingAsset, requireUserAssetDestinations} from "../planning/asset-import-confirmation.js";
import {createAssetImportPlans} from "../planning/asset-import-plans.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {assetHash as contentHash} from "../../storage/asset-blob.js";
import {createAssetImportDictionaries} from "../planning/asset-import-dictionaries.js";
import {managedAssetPathKeys} from "../../game-data/managed/managed-asset-paths.js";
import {beginAssetWriterRecovery, verifyAssetWriterStopped} from "../../storage/asset-writer-state.js";
import {pendingImportBatches, readDirectRecoveryItems} from "../storage/asset-import-batches.js";
import {placeDirectImportBatch, prepareProvidedAssetRepair, recoverDirectImportBatches} from "../direct/asset-direct-placement.js";
import {verificationMetadata} from "../../storage/asset-verification.js";
import {pauseInterruptedImportJobs} from "../storage/asset-import-records.js";
import {recoveryRequired, requireSettledAssetOperations, requireSettledDictionaryReplacement,
  requireSettledImportBatches} from "../../storage/asset-operation-guard.js";
import {operationRoot, readFile, recoverOperation} from "../../storage/asset-operation-journal.js";

import {assetPreferences} from "./asset-preferences.js";

import {readAssignmentText, removePendingAsset} from "./pending-asset-storage.js";

export {listPendingAssets} from "./pending-asset-storage.js";
export {assetPreferences, saveAssetPreference} from "./asset-preferences.js";
export {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";

async function recoverUnderWriterLock(sceneAssets = null) {
  const root = await operationRoot();
  await beginAssetWriterRecovery();
  await verifyAssetWriterStopped();
  if (sceneAssets) await recoverDirectImportBatches(sceneAssets);
  else await requireSettledImportBatches();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    try {
      await verifyAssetWriterStopped(null, Number(name));
      await recoverOperation(root, name, directory);
    } catch (error) {
      if (error.reason === "writer_stop_unconfirmed") throw error;
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error}));
    }
  }
}

export function recoverAssetOperations(sceneAssets = null) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await recoverUnderWriterLock(sceneAssets);
    await pauseInterruptedImportJobs();
    let staging;
    try {
      staging = await opfsDirectory(["cache", "temp", "user_import"]);
    } catch (error) {
      if (error.name === "NotFoundError") return;
      throw error;
    }
    for await (const [name, entry] of staging.entries()) {
      if (entry.kind === "file" && /^(?:source|zip)-[1-9][0-9]*$/.test(name))
        await staging.removeEntry(name);
    }
  });
}

export function repairCommittedImportedAsset(sceneAssets, file, confirmReplace) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    await requireSettledDictionaryReplacement(null);
    await prepareProvidedAssetRepair(sceneAssets, file, confirmReplace);
    await recoverUnderWriterLock(sceneAssets);
    await pauseInterruptedImportJobs();
  });
}

export function repairCommittedImportedAssets(sceneAssets, sources, confirmReplace, {signal} = {}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    await requireSettledDictionaryReplacement(null);
    const sizes = new Set();
    for (const batch of await pendingImportBatches()) {
      if (batch.phase !== "committed") continue;
      for (const item of await readDirectRecoveryItems(batch)) sizes.add(item.size_bytes);
    }
    let unresolved;
    for (const source of sources) {
      signal?.throwIfAborted();
      if (!sizes.has(source.size)) continue;
      const prepared = await source.useFile(file => prepareProvidedAssetRepair(sceneAssets, file, confirmReplace, true));
      if (!prepared) continue;
      try {
        await recoverUnderWriterLock(sceneAssets);
        await pauseInterruptedImportJobs();
        return;
      } catch (error) {
        if (!["committed_missing", "committed_hash_mismatch"].includes(error.reason)) throw error;
        unresolved = error;
      }
    }
    if (unresolved) throw unresolved;
    throw new Error("選んだ素材に、サイズ・SHA-256が一致する復元対象がありません。");
  });
}

export async function resolvePendingAsset({
  sceneAssets, id, deletionGeneration, group = null, confirmed = null,
}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    const text = await readAssignmentText();
    const assignments = assetPolicy("assetAssignments", text);
    if (!assignments.ok) throw new Error(assignments.error);
    const record = assignments.value.items[String(id)];
    if (!record || record.dictionary_status === "invalid"
        || !record.current_path.startsWith(`cache/unknown_resource/${id}/`))
      throw new Error("保留素材の保存先を確認できません。");
    const source = await readFile("./" + record.current_path);
    if (!source || await contentHash(source) !== record.content_sha256)
      throw new Error("保留素材が欠落しているか、内容が記録と一致しません。");
    const extension = record.original_filename.split(".").at(-1);
    const dictionary = await sceneAssets.importDictionary(extension);
    if (!dictionary) return {status: "unmatched"};
    const match = assetPolicy("dictionaryImportPlan", dictionary.text,
      record.original_filename, source.size, record.content_sha256, group, dictionary.schema ?? null);
    if (!match.ok) throw new Error(match.error);
    if (match.value.status !== "matched") return match.value;

    const destinations = assetPolicy("assetOperationDestinations", match.value.paths.map(path => "./assets/" + path));
    if (!destinations.ok) throw new Error(destinations.error);
    requireUserAssetDestinations(destinations.value, await managedAssetPathKeys());
    const receipt = await importReceipt(destinations.value, dictionary.generationId,
      record.content_sha256, group, source.size);
    if (!confirmed) return {status: "matched_pending_confirmation", receipt};
    const approvedHashes = confirmedImport(receipt, confirmed);
    if (replacesExistingAsset(receipt)
        && !(await assetPreferences()).allow_user_asset_override)
      return {status: "override_disabled"};

    const updated = assetPolicy("removeAssetAssignment", text, id);
    if (!updated.ok) throw new Error(updated.error);
    await validateImportFormat(source, extension);
    const verification = verificationMetadata(id, record.original_filename, dictionary.generationId, match.value.group);
    await replaceImportedAsset(receipt.paths, source, approvedHashes, verification);
    await removePendingAsset(record.current_path, updated.value);
    return {status: "dictionary_matched"};
  });
}

export async function importSelectedAsset({sceneAssets, file, deletionGeneration, selection = null, pending = null, confirmed = null}) {
  if (!file.size)
    throw Object.assign(new Error("空の素材は保存できません。"), {supportCode: "ASSET_IMPORT_EMPTY_FILE"});
  const extension = file.name.split(".").at(-1);
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    return importUnderWriterLock({sceneAssets, file, extension, selection, pending, confirmed});
  });
}

export async function withAssetImportJob(sceneAssets, deletionGeneration, signal, run, hashAsset = contentHash) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    signal.throwIfAborted();
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    const generation = await sceneAssets.assetImportDictionaryGeneration();
    const managed = await managedAssetPathKeys();
    const allowOverwrite = (await assetPreferences()).allow_user_asset_override === true;
    const {readDictionary, requireDirectDestinations, dispose} = createAssetImportDictionaries(sceneAssets, generation);
    const importFile = options => {
      signal.throwIfAborted();
      const extension = options.file.name.split(".").at(-1);
      return importUnderWriterLock({...options, sceneAssets, extension, generation, signal, allowOverwrite, readDictionary, managed});
    };
    const {plan, preflight, readyPlan, candidatePaths} = createAssetImportPlans({
      readDictionary, hashAsset, generation, managed, allowOverwrite, signal,
    });
    const direct = (job, targets) => placeDirectImportBatch({
      job, targets, generationId: generation, signal,
      requireDictionary: requireDirectDestinations,
    });
    try {
      return await run(importFile, plan, preflight, direct, readyPlan, candidatePaths);
    } finally {
      dispose();
    }
  });
}
