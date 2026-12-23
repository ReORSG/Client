import {opfsDirectory, readOpfsFileIfPresent} from "../../shared/io.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../../storage/asset-writer-state.js";
import {switchStaticDictionary} from "../../game-data/dictionary/generation/dictionary-activation.js";
import {ACTIVE_DICTIONARY_PATH} from "../../game-data/dictionary/generation/dictionary-pointer.js";
import {applyDictionaryObsoleteFiles} from "../../game-data/dictionary/generation/dictionary-relocation-files.js";
import {dictionaryObsoletePaths} from "../../game-data/dictionary/generation/dictionary-relocation-recovery.js";
import {cacheFile, readActiveCacheName, staticInventory, storeCachedStaticFile,
  verifiedBytes, writeStaticJournalStage} from "./distribution-files.js";
import {activeCacheKey, staticUpdateJournalKey, revisionPattern, staticPrefix} from "./distribution-cache-names.js";

const staticActivationLock = "reorsg-static-activation";

export async function staticChanges(previous, current) {
  const created = [];
  const replaced = [];
  for (const entry of current.values()) {
    const file = await readOpfsFileIfPresent(entry.parts);
    if (!file) {
      created.push(entry.path);
      continue;
    }
    const old = previous.get(entry.path);
    if (!old || !(await verifiedBytes(file, old, "static")).ok)
      throw new Error("起動ファイルの保存先を安全に更新できません: " + entry.path);
    if (entry.sha256 !== old.sha256 || entry.size_bytes !== old.size_bytes) replaced.push(entry.path);
  }
  return {created, replaced};
}

async function planStaticRestore(journal, previous, current, previousCache, baseUrl) {
  if (!Array.isArray(journal.created) || !Array.isArray(journal.replaced))
    throw new Error("起動データの復元記録が不正です。");
  const changed = [...journal.created, ...journal.replaced];
  if (changed.length !== new Set(changed).size || changed.some(path => !current.has(path)) ||
      journal.replaced.some(path => !previous.has(path))) throw new Error("起動データの復元対象が不正です。");
  const replacedPaths = new Set(journal.replaced);
  const restore = [];
  const remove = [];
  for (const path of changed) {
    const entry = current.get(path);
    const file = await readOpfsFileIfPresent(entry.parts);
    if (replacedPaths.has(path)) {
      const old = previous.get(path);
      if (file && (await verifiedBytes(file, old, "static")).ok) continue;
      if (!file || !(await verifiedBytes(file, entry, "static")).ok) throw new Error("起動ファイルを復元できません: " + path);
      await cacheFile(previousCache, old, baseUrl);
      restore.push(old);
    } else if (file) {
      if (file.size !== 0 && !(await verifiedBytes(file, entry, "static")).ok)
        throw new Error("起動ファイルを復元できません: " + path);
      remove.push(entry);
    }
  }
  return {restore, remove};
}

async function restoreStaticFiles(journal, previous, current, previousCache, baseUrl) {
  const {restore, remove} = await planStaticRestore(journal, previous, current, previousCache, baseUrl);
  if (!restore.length && !remove.length) return;
  const id = await allocateLocalId("operation_id");
  await trackDestinationWrites(id, [...restore, ...remove].map(entry => "./" + entry.parts.join("/")), async () => {
    for (const entry of restore) await storeCachedStaticFile(previousCache, entry, baseUrl);
    for (const entry of remove) {
      const directory = await opfsDirectory(entry.parts.slice(0, -1));
      await directory.removeEntry(entry.parts.at(-1));
    }
  });
}

async function readRecoveryJournal(control, journalUrl) {
  const record = await control.match(journalUrl);
  return record ? record.json() : null;
}

export async function recoverStaticRevision(control, baseUrl) {
  const journalUrl = new URL(staticUpdateJournalKey, baseUrl);
  const journal = await readRecoveryJournal(control, journalUrl);
  if (!journal || journal.stage === "committed") return;
  // The worker holds the same lock until its active cache pointer write settles.
  return navigator.locks.request(staticActivationLock, {mode:"exclusive"}, async () => {
    const current = await readRecoveryJournal(control, journalUrl);
    if (current?.replacement && current.stage !== "committed")
      await recoverStaticReplacement(control, baseUrl, journalUrl, current);
  });
}

async function recoverStaticReplacement(control, baseUrl, journalUrl, journal) {
  await verifyAssetWriterStopped();
  const name = await readActiveCacheName(control, new URL(activeCacheKey, baseUrl));
  const version = journal.manifest_sha256;
  if (!revisionPattern.test(version) || !journal.base_active_revision?.startsWith(staticPrefix))
    throw new Error("起動データの復元記録が不正です。");
  if (name !== staticPrefix + version) {
    if (name !== journal.base_active_revision) throw new Error("使用中の起動データが変更されました。");
    const previousCache = await caches.open(name);
    const previous = await staticInventory(previousCache, name.slice(staticPrefix.length), baseUrl);
    const next = await staticInventory(await caches.open(staticPrefix + version), version, baseUrl);
    await restoreStaticFiles(journal.replacement, previous.files, next.files, previousCache, baseUrl);
    if (journal.dictionary) {
      const paths = await dictionaryObsoletePaths(journal.dictionary, journal.operation_id);
      await trackDestinationWrites(await allocateLocalId("operation_id"), [ACTIVE_DICTIONARY_PATH, ...paths], async () => {
        await applyDictionaryObsoleteFiles(journal.dictionary, journal.operation_id, "restore");
        await switchStaticDictionary(journal.dictionary, false);
      });
    }
    await control.delete(journalUrl);
    return;
  }
  if (journal.dictionary) {
    await dictionaryObsoletePaths(journal.dictionary, journal.operation_id);
    await applyDictionaryObsoleteFiles(journal.dictionary, journal.operation_id, "verify");
    await switchStaticDictionary(journal.dictionary, true, true);
  }
  await writeStaticJournalStage(control, journalUrl, journal, "committed");
}
