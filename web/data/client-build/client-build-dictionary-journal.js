import "../../build-state.js";
import {allocateLocalId, ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {applyDictionaryObsoleteFiles} from "../dictionary/dictionary-relocation-files.js";
import {dictionaryObsoletePaths} from "../dictionary/dictionary-relocation-recovery.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../storage/asset-writer-state.js";

function matchesDictionary(dictionary, expected) {
  return dictionary && expected && dictionary.generation_id === expected.generation_id &&
    dictionary.dictionary_version === expected.dictionary_version &&
    dictionary.manifest_sha256 === expected.manifest_sha256;
}

function requireCurrentRecovery(state, journal, active) {
  const current = state.active;
  const currentJournal = state.dictionaryJournal;
  if (state.pending || !currentJournal || currentJournal.id !== journal.id ||
      currentJournal.owner !== journal.owner || !current || current.id !== active.id ||
      current.manifestHash !== active.manifestHash || current.cacheName !== active.cacheName ||
      current.active_revision !== active.active_revision || !matchesDictionary(current.dictionary, active.dictionary))
    throw new Error("復旧中に使用中のBuildまたは素材辞書の更新記録が変更されました。");
}

async function clearRestoredJournal(journal, active) {
  await reorsgClientBuildState(state => {
    requireCurrentRecovery(state, journal, active);
    return {...state, dictionaryJournal:null};
  });
}

export async function recoverBuildDictionary({locked = false} = {}) {
  if (typeof indexedDB === "undefined") return;
  const restore = async () => {
    const {active, pending, dictionaryJournal:journal} = await reorsgClientBuildState();
    if (pending || !journal) return;
    if (!matchesDictionary(active?.dictionary, journal.plan?.previous))
      throw new Error("中断した辞書更新の復旧記録と使用中の素材辞書が一致しません。");
    await verifyAssetWriterStopped();
    const paths = await dictionaryObsoletePaths(journal.plan, journal.id);
    await trackDestinationWrites(await allocateLocalId("operation_id"), paths, async () => {
      requireCurrentRecovery(await reorsgClientBuildState(), journal, active);
      await applyDictionaryObsoleteFiles(journal.plan, journal.id, "restore");
    });
    await clearRestoredJournal(journal, active);
  };
  if (locked) await restore();
  else if ((await reorsgClientBuildState()).dictionaryJournal)
    await withLocks(ASSET_STORAGE_WRITE_LOCKS, restore);
}

export async function verifyBuildDictionary() {
  const {dictionaryJournal:journal} = await reorsgClientBuildState();
  if (!journal) return;
  await verifyAssetWriterStopped();
  await dictionaryObsoletePaths(journal.plan, journal.id);
  await applyDictionaryObsoleteFiles(journal.plan, journal.id, "verify");
}
