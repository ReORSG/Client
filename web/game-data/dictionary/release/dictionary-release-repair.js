import {assetPolicy, boundary, digest, fail, ok, opfsDirectory, readDirectoryFile, readOpfsFileIfPresent,
  writeFile} from "../../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../../storage/offline-store.js";
import {requireSettledAssetOperations} from "../../../storage/asset-operation-guard.js";
import {isActiveBuildWritable, selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";
import {verifiedBytes} from "../../../distribution/cache/distribution-files.js";
import {GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";
import {readActiveRecord, syncDictionaryPointer} from "../generation/dictionary-pointer.js";
import {checkDictionaryRelease, manifestHashConflict, manifestName} from "./dictionary-release.js";
import {acquireReleaseFiles, fetchDictionaryFile, readMatchingDictionary, validateReleaseJson} from "./dictionary-release-files.js";

async function checkReplacementDictionary(failure, active, signal, onProgress) {
  if (![404, 410].includes(failure.httpStatus)) return failure;
  const unavailable = {...failure, kind:"fixed_dictionary_unavailable",
    diagnostic:"fixed_dictionary_unavailable", dictionaryVersion:active.dictionary_version};
  const checked = await checkDictionaryRelease(signal);
  if (!checked.ok) return {...unavailable,
    error:"使用中の辞書は配布を終了しており、最新の辞書目録も確認できませんでした。",
    candidateDiagnostic:checked.diagnostic ?? checked.kind, candidatePath:checked.path};
  const version = checked.value.manifest.dictionary_version;
  if (version <= active.dictionary_version) return {...unavailable,
    error:"使用中の辞書は再取得できません。更新候補となる新しい辞書が公開されていません。",
    candidateDiagnostic:"newer_dictionary_unavailable", candidateVersion:version};
  const acquired = await acquireReleaseFiles(checked.value, signal, onProgress);
  if (!acquired.ok) return {...unavailable,
    error:"使用中の辞書は再取得できません。新しい辞書の配布データも検証できませんでした。",
    candidateDiagnostic:acquired.diagnostic ?? acquired.kind, candidatePath:acquired.path,
    candidateVersion:version};
  return {...unavailable,
    error:`使用中の辞書は再取得できません。新しい辞書（Version ${version}）の配布ファイルを検証しました。`,
    candidateVersion:version, candidateDiagnostic:"candidate_files_verified"};
}

export async function repairSavedDictionaryRelease({
  signal, onProgress = () => {}, expectedBuild = selectedClientBuild(),
} = {}) {
  const readActive = async () => {
    if (selectedClientBuild() !== expectedBuild ||
        (expectedBuild && (!await isActiveBuildWritable(expectedBuild) || selectedClientBuild() !== expectedBuild)))
      throw Object.assign(new Error("使用中の素材辞書が変更されました。"),
        {supportCode:"ASSET_DICTIONARY_REPAIR_FAILED", reason:"dictionary_generation_changed"});
    if (expectedBuild) {
      const record = assetPolicy("dictionaryGeneration", JSON.stringify(expectedBuild.dictionary));
      if (!record.ok) throw new Error(record.error);
      return record.value;
    }
    try { return await readActiveRecord(await opfsDirectory(["assets", "dict"])); }
    catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  };
  const active = await readActive();
  if (!active?.dictionary_version) return null;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const prefix = `dictionaries/${active.dictionary_version}/`;
  const parts = [...GENERATIONS_PATH, String(active.generation_id)];
  const localRead = await boundary(async () => {
    const savedManifest = await readOpfsFileIfPresent([...parts, manifestName]);
    return savedManifest && savedManifest.size <= limit.value ? savedManifest.arrayBuffer() : null;
  });
  signal?.throwIfAborted();
  const localBytes = localRead.ok ? localRead.value : null;
  const bytes = localBytes && await digest(localBytes) === active.manifest_sha256 ? ok(localBytes)
    : await fetchDictionaryFile(prefix + manifestName, limit.value, signal);
  if (!bytes.ok) return checkReplacementDictionary(bytes, active, signal, onProgress);
  const hash = await digest(bytes.value);
  signal?.throwIfAborted();
  if (hash !== active.manifest_sha256)
    return manifestHashConflict("保存した辞書世代と固定目録の内容が異なります。", prefix + manifestName,
      active.manifest_sha256, hash, active.dictionary_version);
  const parsed = validateReleaseJson(bytes.value, prefix + manifestName);
  if (!parsed.ok) return parsed;
  if (parsed.value.dictionary_version !== active.dictionary_version || parsed.value.source_commit_sha !== active.commit_sha ||
      parsed.value.dictionary_schema_version !== active.dictionary_schema_version)
    return {...fail("保存した辞書世代と固定目録の識別情報が異なります。"), diagnostic:"dictionary_identity_conflict"};
  const release = {manifest:parsed.value, prefix, hash, bytes:bytes.value};
  const acquired = await acquireReleaseFiles(release, signal, onProgress, parts, null, {repairActive:true});
  if (!acquired.ok) return checkReplacementDictionary(acquired, active, signal, onProgress);
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await requireSettledAssetOperations();
    const current = await readActive();
    if (current?.generation_id !== active.generation_id || current.manifest_sha256 !== hash ||
        current.active_revision !== active.active_revision)
      return {...fail("修復中に使用中の辞書が変わりました。"), diagnostic:"dictionary_generation_changed"};
    for (const entry of release.manifest.files) {
      const [extension, name] = entry.path.split("/");
      signal?.throwIfAborted();
      const location = [...parts, extension];
      if (await readMatchingDictionary(parts, entry, signal)) continue;
      const saved = await boundary(async () => {
        const directory = await opfsDirectory(location, true);
        await writeFile(directory, name, acquired.value.get(entry.path), () => signal?.throwIfAborted());
        return verifiedBytes(await readDirectoryFile(directory, name), entry, "dictionary");
      });
      signal?.throwIfAborted();
      const checked = saved.ok ? saved.value : saved;
      if (!checked.ok) return {...checked, exception:checked.exception, path:prefix + entry.path,
        logContext:{...checked.logContext, stage:saved.ok ? "verify_dictionary_repair" : "write_dictionary_repair",
          expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
    }
    signal?.throwIfAborted();
    const manifestEntry = {path:manifestName, size_bytes:release.bytes.byteLength, sha256:hash};
    if (!await readMatchingDictionary(parts, manifestEntry, signal)) {
      const saved = await boundary(async () => {
        const root = await opfsDirectory(parts);
        await writeFile(root, manifestName, release.bytes, () => signal?.throwIfAborted());
        signal?.throwIfAborted();
        return verifiedBytes(await readDirectoryFile(root, manifestName), manifestEntry, "dictionary");
      });
      signal?.throwIfAborted();
      const checked = saved.ok ? saved.value : saved;
      if (!checked.ok)
        return {...checked, ...fail("使用中の辞書目録を修復できませんでした。"),
          exception:checked.exception, path:prefix + manifestName,
          diagnostic:saved.ok ? "dictionary_manifest_readback_failed" : "dictionary_manifest_repair_failed"};
    }
    signal?.throwIfAborted();
    if (expectedBuild) await syncDictionaryPointer(await readActive(), signal);
    return ok(null);
  });
}
