import {assetPolicy, digest, fail, ok, opfsDirectory, readDirectoryFile, readOpfsFileIfPresent,
  writeFile} from "../../../shared/io.js";
import {GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";
import {prepareVersionedDictionary} from "../generation/dictionary-generation.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../../storage/offline-store.js";
import {verifiedBytes} from "../../../distribution/cache/distribution-files.js";
import {acquireReleaseFiles, cachedDictionaryBytes, fetchDictionaryFile, readMatchingDictionary,
  validateReleaseJson} from "./dictionary-release-files.js";
import {isActiveBuildWritable, selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";

export const manifestName = "asset_dictionary_manifest.json";
const initialCacheName = hash => "reorsg-initial-dictionary-" + hash;

export function clearInitialDictionaryCache(hash) {
  return caches.delete(initialCacheName(hash));
}

export function manifestHashConflict(message, path, expected, actual, version) {
  return {...fail(message), path, diagnostic:"dictionary_manifest_conflict",
    logContext:{stage:"verify_dictionary_manifest_hash", expected_sha256:expected,
      actual_sha256:actual, expected_dictionary_version:version}};
}

export async function checkDictionaryRelease(signal, pinned, initialScope) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  if (pinned) {
    const {version, hash, generation_id:generationId} = pinned;
    const reference = assetPolicy("validInitialDictionaryReference", {version, hash, generation_id:generationId});
    if (!reference.ok) return reference;
    if (!reference.value)
      return {...fail("保存した辞書の再開情報が不正です。"), diagnostic:"invalid_initial_dictionary_reference"};
    const prefix = `dictionaries/${version}/`;
    const path = prefix + manifestName;
    const local = generationId === undefined ? null : await readMatchingInitialManifest(generationId, hash, limit.value, signal);
    const cache = !local && initialScope && await caches.open(initialCacheName(hash));
    const cached = cache && await cachedDictionaryBytes(cache, new URL(path, initialScope), limit.value, signal);
    const verified = local ?? (cached && await digest(cached) === hash ? cached : null);
    const fixed = verified ? ok(verified) : await fetchDictionaryFile(path, limit.value, signal);
    if (!fixed.ok) return fixed;
    const actual = verified ? hash : await digest(fixed.value);
    signal?.throwIfAborted();
    if (actual !== hash)
      return manifestHashConflict("固定辞書目録が最初に確認した内容と一致しません。", path, hash, actual, version);
    const parsed = validateReleaseJson(fixed.value, path);
    if (!parsed.ok) return parsed;
    if (parsed.value.dictionary_version !== version)
      return {...fail("固定辞書目録の世代が一致しません。"), diagnostic:"dictionary_manifest_conflict"};
    return ok({manifest:parsed.value, prefix, hash, bytes:fixed.value});
  }
  const latest = await fetchDictionaryFile(manifestName, limit.value, signal);
  if (!latest.ok) return latest;
  const parsed = validateReleaseJson(latest.value, manifestName);
  if (!parsed.ok) return parsed;
  const manifest = parsed.value;
  const prefix = `dictionaries/${manifest.dictionary_version}/`;
  const immutable = await fetchDictionaryFile(prefix + manifestName, limit.value, signal);
  if (!immutable.ok) return immutable;
  const hash = await digest(latest.value);
  const actual = await digest(immutable.value);
  signal?.throwIfAborted();
  if (hash !== actual)
    return manifestHashConflict("最新辞書目録と固定世代の目録が一致しません。", prefix + manifestName,
      hash, actual, manifest.dictionary_version);
  return ok({manifest, prefix, hash, bytes:immutable.value});
}

async function readMatchingInitialManifest(generationId, hash, limit, signal) {
  signal?.throwIfAborted();
  const manifest = await readOpfsFileIfPresent([...GENERATIONS_PATH, String(generationId), manifestName]);
  if (!manifest || manifest.size > limit) return null;
  const bytes = await manifest.arrayBuffer();
  const actualHash = await digest(bytes);
  signal?.throwIfAborted();
  return actualHash === hash ? bytes : null;
}

export async function stageDictionaryRelease(release, {
  signal, onProgress = () => {}, locked = false, expectedActive = null, initialScope, initialGenerationId,
} = {}) {
  const changed = () => ({...fail("使用中の配布世代が変更されました。"),
    kind:"deferred", diagnostic:"dictionary_generation_changed"});
  if (expectedActive && !await isActiveBuildWritable(expectedActive)) return changed();
  const {manifest} = release;
  const runtime = assetPolicy("runtimeDictionaryDigests", manifest.files);
  if (!runtime.ok) return runtime;
  const runtimePaths = new Set(runtime.value.map(({path}) => path));
  const savedRelease = generation => ok({generation, version:manifest.dictionary_version,
    schema:manifest.dictionary_schema_version, sourceCommit:manifest.source_commit_sha, hash:release.hash});
  const pinnedGeneration = initialScope && Number.isSafeInteger(initialGenerationId) && initialGenerationId > 0
    ? initialGenerationId : null;
  if (pinnedGeneration !== null) {
    const read = () => readInitialDictionaryGeneration(pinnedGeneration, release, runtimePaths, signal);
    const generation = locked ? await read() : await withLocks(ASSET_STORAGE_WRITE_LOCKS, read, {signal});
    if (generation) {
      onProgress("保存済みの素材辞書を検証済み", manifest.files.length, manifest.files.length);
      return savedRelease(generation);
    }
  }
  // Even a damaged candidate can supply individual files that match the pinned release.
  const generationId = pinnedGeneration ?? selectedClientBuild()?.dictionary?.generation_id;
  const localParts = Number.isSafeInteger(generationId) && generationId > 0
    ? [...GENERATIONS_PATH, String(generationId)] : null;
  let initialStage;
  if (initialScope) {
    const cache = await caches.open(initialCacheName(release.hash));
    signal?.throwIfAborted();
    await cache.put(new URL(release.prefix + manifestName, initialScope), new Response(release.bytes));
    initialStage = {cache, scope:initialScope};
  }
  const acquired = await acquireReleaseFiles(release, signal, onProgress, localParts, initialStage);
  if (!acquired.ok) return acquired;
  const files = acquired.value;
  const save = async () => {
    signal?.throwIfAborted();
    if (expectedActive && !await isActiveBuildWritable(expectedActive)) return changed();
    const generation = await prepareVersionedDictionary({
      validationLevel:"digest_verified",
      digestEntries:runtime.value,
      signal,
      readSource:path => files.get(path.slice("assets/dict/".length)),
    });
    const parts = [...GENERATIONS_PATH, String(generation.generationId)];
    const root = await opfsDirectory(parts);
    for (const entry of manifest.files) {
      signal?.throwIfAborted();
      const [extension, name] = entry.path.split("/");
      if (runtimePaths.has(entry.path)) continue;
      const directory = await opfsDirectory([...parts, extension], true);
      await writeFile(directory, name, files.get(entry.path));
      const checked = await verifiedBytes(await readDirectoryFile(directory, name), entry, "dictionary");
      if (!checked.ok) return checked;
    }
    signal?.throwIfAborted();
    await writeFile(root, manifestName, release.bytes);
    if (await digest(await (await readDirectoryFile(root, manifestName)).arrayBuffer()) !== release.hash)
      return fail("保存した辞書目録の読戻しに失敗しました。");
    return savedRelease(generation);
  };
  return locked ? save() : withLocks(ASSET_STORAGE_WRITE_LOCKS, save, {signal});
}

async function readInitialDictionaryGeneration(generationId, release, runtimePaths, signal) {
  signal?.throwIfAborted();
  const parts = [...GENERATIONS_PATH, String(generationId)];
  const manifest = await readMatchingInitialManifest(generationId, release.hash, release.bytes.byteLength, signal);
  if (!manifest || manifest.byteLength !== release.bytes.byteLength) return null;
  const files = {};
  for (const entry of release.manifest.files) {
    signal?.throwIfAborted();
    const verified = await readMatchingDictionary(parts, entry);
    const extension = entry.path.split("/")[0];
    if (!verified || !validateReleaseJson(verified.value, entry.path, extension, release.manifest.dictionary_schema_version).ok) return null;
    if (runtimePaths.has(entry.path)) files[extension] = {sha256:entry.sha256, sizeBytes:entry.size_bytes};
  }
  signal?.throwIfAborted();
  return {generationId, validationLevel:"digest_verified", files};
}
