import {pendingImportBatches} from "./legacy-import-journal.js";
import {distributionBaseUrl} from "../shared/distribution-url.js";
import {operationRoot, readOperationJournal} from "./asset-operation-journal.js";
import {verifyAssetWriterStopped} from "./asset-writer-state.js";
import {activeCacheName, staticUpdateJournalKey} from "../distribution/cache/distribution-cache-names.js";
import "../build-state.js";

export function recoveryRequired(error) {
  return Object.assign(error, {supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED"});
}

export async function requireSettledImportBatches(path = null) {
  try {
    const batches = await pendingImportBatches(true);
    if (batches.some(batch => path === null ||
        batch.items.some(item => item.entries.some(entry => entry.destination_path === path))))
      throw new Error("未処理の素材配置バッチがあります。");
  } catch (error) {
    throw recoveryRequired(error);
  }
}

export async function requireSettledDictionaryReplacement(path) {
  if (!globalThis.caches || !globalThis.location?.href) return;
  try {
    const control = await caches.open(activeCacheName);
    const response = await control.match(new URL(staticUpdateJournalKey, distributionBaseUrl()));
    if (!response) return;
    const journal = await response.json();
    if (journal.stage === "committed" || !journal.dictionary) return;
    if (path === null || (journal.dictionary.obsolete ?? []).some(entry =>
      entry.path === path || entry.relocation?.targets?.includes(path)))
      throw new Error("素材辞書の切り替えを復元する必要があります。");
  } catch (error) {
    throw recoveryRequired(error);
  }
}

// The caller holds the shared or exclusive data writer lock.
export async function requireSettledAssetOperations(path = null, {rejectPreparingBuild = false} = {}) {
  if (path === null && typeof indexedDB !== "undefined" && globalThis.navigator?.serviceWorker?.controller) {
    const build = await reorsgClientBuildState();
    if (rejectPreparingBuild && build.preparing)
      throw recoveryRequired(new Error("Clientの更新準備中は保存データを削除できません。"));
    if (build.pending || build.dictionaryJournal)
      throw recoveryRequired(new Error("Client更新の復旧が必要です。"));
  }
  await verifyAssetWriterStopped(path);
  await requireSettledImportBatches(path);
  await requireSettledDictionaryReplacement(path);
  const root = await operationRoot();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    let journal;
    try {
      journal = await readOperationJournal(name, directory);
    } catch (error) {
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error}));
    }
    if (path === null || journal.entries.some(entry => entry.destination_path === path)) {
      const detail = path === null ? "" : `: ${path}`;
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）${detail}`));
    }
  }
}
