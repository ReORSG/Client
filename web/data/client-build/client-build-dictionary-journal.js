import "../../build-state.js";
import {allocateLocalId, ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {applyDictionaryObsoleteFiles} from "../dictionary/dictionary-relocation-files.js";
import {dictionaryObsoletePaths} from "../dictionary/dictionary-relocation-recovery.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../storage/asset-writer-state.js";

async function clearJournal(id) {
  await reorsgClientBuildState(state => {
    if (state.dictionaryJournal?.id === id) return {...state, dictionaryJournal:null};
  });
}

export async function recoverBuildDictionary({locked = false} = {}) {
  if (typeof indexedDB === "undefined") return;
  const restore = async () => {
    const {active, pending, dictionaryJournal:journal} = await reorsgClientBuildState();
    if (pending || !journal) return;
    const previous = journal.plan?.previous;
    const dictionary = active?.dictionary;
    if (!dictionary || !previous || dictionary.generation_id !== previous.generation_id ||
        dictionary.dictionary_version !== previous.dictionary_version ||
        dictionary.manifest_sha256 !== previous.manifest_sha256)
      throw new Error("中断した辞書更新の復旧記録と使用中の素材辞書が一致しません。");
    await verifyAssetWriterStopped();
    const paths = await dictionaryObsoletePaths(journal.plan, journal.id);
    await trackDestinationWrites(await allocateLocalId("operation_id"), paths,
      () => applyDictionaryObsoleteFiles(journal.plan, journal.id, "restore"));
    await clearJournal(journal.id);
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
