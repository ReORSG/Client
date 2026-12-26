import {writeAssetBlob} from "../../../storage/asset-blob.js";
import {assetPolicy, opfsDirectory, writeFile} from "../../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../../storage/offline-store.js";
import {verifyAssetWriterStopped} from "../../../storage/asset-writer-state.js";

import {EXTENSIONS, GENERATIONS_PATH, readVerifiedDictionary} from "./dictionary-generation-files.js";
import {policy} from "../runtime/dictionary-policy.js";
import {ACTIVE_RECORD_FILENAME, readActiveRecord} from "./dictionary-pointer.js";

export async function checkedDictionaryReplacement(generation, {commitSha, releaseTag, release}, active,
  {legacyRecovery = false} = {}) {
  if (!assetPolicy("source", {schema_version: 2, commit_sha: commitSha, release_tag: releaseTag}).ok)
    throw new Error("Invalid dictionary release identity");
  const revision = policy("dictionaryPublicationRevision", generation.generationId,
    generation.validationLevel, active?.active_revision ?? null);
  const directory = await opfsDirectory([...GENERATIONS_PATH, String(generation.generationId)]);
  const previous = legacyRecovery && active && await opfsDirectory([...GENERATIONS_PATH, String(active.generation_id)]);
  const transitions = {};
  const decoder = new TextDecoder("utf-8", {fatal:true});
  for (const extension of EXTENSIONS) {
    const key = extension.toLowerCase();
    const metadata = generation.files[key];
    const bytes = await readVerifiedDictionary(directory, key, metadata);
    const text = decoder.decode(bytes);
    if (previous) {
      const old = active.files[key];
      const previousBytes = await readVerifiedDictionary(previous, key, {sha256:old.sha256,sizeBytes:old.size_bytes});
      transitions[key] = policy("dictionaryTransition", decoder.decode(previousBytes), text, extension);
    }
    if (!legacyRecovery || !previous) policy("dictionaryText", text, extension);
  }
  const record = policy("dictionaryPublicationRecord", generation, revision, commitSha, releaseTag, release);
  return {record, transitions};
}

export async function activateDictionaryGeneration(generation, {
  commitSha, releaseTag, release, baseActiveRevision, prepareActivation, signal,
}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    signal?.throwIfAborted();
    await verifyAssetWriterStopped();
    const dictionary = await opfsDirectory(["assets", "dict"]);
    const active = await readActiveRecord(dictionary);
    if ((active?.active_revision ?? null) !== baseActiveRevision) throw new Error("Dictionary active revision changed");
    if (active && typeof prepareActivation !== "function")
      throw new Error("Dictionary replacement requires Scene validation");
    const {record} = await checkedDictionaryReplacement(generation, {commitSha, releaseTag, release}, active);
    // On first installation there is no displayed Scene or existing generation to replace.
    if (prepareActivation) await prepareActivation(record);
    signal?.throwIfAborted();
    await writeFile(dictionary, ACTIVE_RECORD_FILENAME, JSON.stringify(record), () => signal?.throwIfAborted());
    return record;
  });
}

// The static update journal and writer ticket protect this compare-and-set.
export async function switchStaticDictionary(replacement, useNext, verifyOnly = false) {
  const [previous, next] = policy("dictionaryReplacement",
    JSON.stringify(replacement.previous), JSON.stringify(replacement.next));
  const directory = await opfsDirectory(["assets", "dict"]);
  const active = JSON.stringify(await readActiveRecord(directory));
  const target = JSON.stringify(useNext ? next : previous);
  if (active === target) return;
  if (verifyOnly || active !== JSON.stringify(useNext ? previous : next))
    throw new Error("使用中の素材辞書が切り替え記録と一致しません。");
  await writeAssetBlob(directory, ACTIVE_RECORD_FILENAME, new Blob([target]));
  if (JSON.stringify(await readActiveRecord(directory)) !== target)
    throw new Error("切り替えた素材辞書の読戻しに失敗しました。");
}
