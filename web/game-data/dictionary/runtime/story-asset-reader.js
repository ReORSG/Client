import {assetPolicy, boundary, fail, ok, opfsDirectory, readBoundedBody} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {assetHash} from "../../../storage/asset-blob.js";
import {verifyStoredAsset} from "../../../storage/asset-verification.js";
import {requireSettledAssetOperations} from "../../../storage/asset-operation-guard.js";
import {isActiveBuildWritable, selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";
import {FILENAME, GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";
import {manifestName} from "../release/dictionary-release.js";

async function readStoryStorage(path, read) {
  try {
    return await read();
  } catch (error) {
    if (error.name === "TypeMismatchError")
      throw Object.assign(new Error("ストーリー用の保存先がファイルまたはフォルダーの構成と一致しません。", {cause:error}),
        {supportCode:"STORY_ASSET_STORAGE_PATH_INVALID", assetPath:path});
    if (["NotAllowedError", "NotFoundError", "NotReadableError", "SecurityError"].includes(error.name))
      throw Object.assign(new Error("ストーリー用のファイルを保存領域から読み込めません。", {cause:error}),
        {supportCode:"STORY_ASSET_STORAGE_READ_FAILED", assetPath:path});
    throw error;
  }
}

function readStoryFile(parts) {
  return readStoryStorage(storyStoragePath(parts), async () => {
    let handle;
    try {
      const directory = await opfsDirectory(parts.slice(0, -1));
      handle = await directory.getFileHandle(parts.at(-1));
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
    return handle.getFile();
  });
}

function storyStoragePath(parts) {
  return `./${parts.join("/")}`;
}

async function readDictionaryBytes(parts, signal) {
  signal?.throwIfAborted();
  const file = await readStoryFile(parts);
  signal?.throwIfAborted();
  if (!file) throw Object.assign(new Error("ストーリー用の素材辞書のファイルが保存されていません。"),
    {supportCode:"STORY_DICTIONARY_FILE_MISSING", assetPath:storyStoragePath(parts)});
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) throw new Error(limit.error);
  if (file.size > limit.value) throw Object.assign(new Error("ストーリー用の素材辞書がサイズ上限を超えています。"),
    {supportCode:"STORY_DICTIONARY_FILE_TOO_LARGE", assetPath:storyStoragePath(parts)});
  const path = storyStoragePath(parts);
  const bytes = await readStoryStorage(path, () => readBoundedBody(new Response(file), file.size, undefined, signal));
  signal?.throwIfAborted();
  if (!bytes.ok || bytes.value.byteLength !== file.size)
    throw Object.assign(new Error("ストーリー用の素材辞書を保存時のサイズで読み込めません。"),
      {supportCode:"STORY_ASSET_STORAGE_READ_FAILED", assetPath:path});
  return bytes.value;
}

function verifiedDictionaryRecord(active) {
  const text = JSON.stringify(active);
  const checked = assetPolicy("dictionaryGeneration", text);
  if (!checked.ok) throw Object.assign(new Error(checked.error), {reason:checked.error});
  return {text, generation:BigInt(checked.value.generation_id)};
}

// The caller holds the active Build and asset-storage locks for this inspection.
export async function verifyStoredStoryEntry(active) {
  await requireSettledAssetOperations();
  const {text, generation} = verifiedDictionaryRecord(active);
  const root = [...GENERATIONS_PATH, String(generation)];
  const manifest = await readDictionaryBytes([...root, manifestName]);
  const bytes = await readDictionaryBytes([...root, "html", FILENAME]);
  const dictionary = rustCore().StoryDictionary.for_entry(bytes, text, manifest);
  try {
    const paths = dictionary.entry_candidate_paths(generation);
    const {verifiedDigests} = await readStoryCandidates(paths);
    dictionary.verify_entry(verifiedDigests);
  } finally {
    dictionary.free();
  }
}

async function readStoryCandidates(paths, signal) {
  const files = new Map();
  const digests = Object.create(null);
  for (const path of paths) {
    signal?.throwIfAborted();
    const file = await readStoryFile(path.slice(2).split("/"));
    if (!file) continue;
    const hash = await readStoryStorage(path, async () => {
      const recordedHash = await verifyStoredAsset(path, file, signal);
      signal?.throwIfAborted();
      return recordedHash ?? assetHash(file, signal);
    });
    signal?.throwIfAborted();
    files.set(path, {file, hash});
    digests[path] = hash.match(/../g).map(byte => Number.parseInt(byte, 16));
  }
  return {files, verifiedDigests:JSON.stringify(digests)};
}

// Only a verified episode inventory can authorize reading the fixed entry page.
export async function withVerifiedStoryEntry({part, questId, verifiedQuestIds, ...options}, useEntry) {
  const checked = await boundary(() => JSON.parse(rustCore().story_entry_parameters(
    JSON.stringify(part), JSON.stringify(questId), JSON.stringify([...verifiedQuestIds]))));
  if (!checked.ok) return checked;
  const entry = checked.value;
  if (!entry.ok) return entry;
  const {basename, sid, story_index:storyIndex} = entry.value;
  return withVerifiedStoryReference({...options, reference:basename}, asset =>
    useEntry({...asset, sid, storyIndex}));
}

// The trusted dependency parser supplies a reference, not a physical OPFS path.
export async function withVerifiedStoryReference({reference, ...options}, useAsset) {
  const parsed = assetPolicy("relativeStoryReference", reference);
  if (!parsed.ok) return parsed;
  return withVerifiedStoryAsset({...options, ...parsed.value}, useAsset);
}

// Prepare the reference under the read lock and publish the result only after revalidation.
export async function withVerifiedStoryAsset({basename, extension, approvedPaths, localRevision, verifyFile, signal}, useAsset) {
  const prepare = async () => {
    signal?.throwIfAborted();
    await requireSettledAssetOperations();
    signal?.throwIfAborted();
    const {StoryDictionary} = rustCore();
    if (!StoryDictionary.supports_extension(extension)) return fail("ストーリー素材の拡張子に対応していません。");
    const build = selectedClientBuild();
    const active = build?.dictionary;
    if (!active || !await isActiveBuildWritable(build)) return fail("使用中の素材辞書を確認できません。");
    const revision = localRevision();
    const {text, generation} = verifiedDictionaryRecord(active);
    const root = [...GENERATIONS_PATH, String(generation)];
    const manifest = await readDictionaryBytes([...root, manifestName], signal);
    const bytes = await readDictionaryBytes([...root, extension, FILENAME], signal);
    signal?.throwIfAborted();
    const dictionary = new StoryDictionary(bytes, extension, text, manifest, [...approvedPaths]);
    try {
      const paths = dictionary.candidate_paths(basename, generation);
      const {files, verifiedDigests} = await readStoryCandidates(paths, signal);
      const reference = dictionary.resolve_verified_asset(basename, generation, BigInt(revision), verifiedDigests);
      async function currentPath(digests = verifiedDigests) {
        signal?.throwIfAborted();
        if (!await isActiveBuildWritable(build)) throw new Error("使用中の素材辞書が変更されました。");
        signal?.throwIfAborted();
        return reference.path_if_current(generation, BigInt(localRevision()), digests);
      }
      try {
        const path = await currentPath();
        const {file, hash} = files.get(path);
        const verified = await verifyFile(file, path, hash);
        signal?.throwIfAborted();
        if (!verified.ok) return verified;
        await currentPath();
        const prepared = await useAsset({
          path, file, dictionaryGeneration:active.generation_id, localChangeRevision:revision,
        });
        signal?.throwIfAborted();
        const latest = await readStoryCandidates(paths, signal);
        if (latest.files.get(path)?.hash !== hash)
          return {...fail("確認中に保存済みのストーリー素材が変更されました。"),
            code:"STORY_ASSET_CHANGED", path};
        const confirmed = dictionary.resolve_verified_asset(basename, generation, BigInt(revision), latest.verifiedDigests);
        try {
          await currentPath(latest.verifiedDigests);
        } finally {
          confirmed.free();
        }
        return ok({prepared, build, revision, path});
      } finally {
        reference.free();
      }
    } finally {
      dictionary.free();
    }
  };
  const readLock = {mode:"shared", signal};
  // Import workers can hold the I/O lock in shared mode while their owner writes.
  const attempt = await boundary(async () => {
    const result = await navigator.locks.request("asset-storage-owner", readLock, () =>
      navigator.locks.request("asset-storage-io", readLock, prepare));
    if (!result.ok) return result;
    signal?.throwIfAborted();
    const {prepared, build, revision, path} = result.value;
    const currentBuild = await isActiveBuildWritable(build);
    signal?.throwIfAborted();
    if (!currentBuild || localRevision() !== revision)
      return {...fail("確認中にストーリー素材の参照が失効しました。再準備してください。"),
        code:"STORY_ASSET_CHANGED", path};
    return ok(prepared);
  });
  if (attempt.ok) return attempt.value;
  if (attempt.exception?.assetPath) attempt.path = attempt.exception.assetPath;
  return attempt;
}
