import {assetPolicy, boundary, fail, ok, readOpfsFile, readOpfsFileIfPresent} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {assetHash} from "../storage/asset-blob.js";
import {verifyStoredAsset} from "../storage/asset-verification.js";
import {isActiveBuildWritable, selectedClientBuild} from "../client-build/client-build-storage.js";
import {FILENAME, GENERATIONS_PATH} from "./dictionary-generation-files.js";
import {manifestName} from "./dictionary-release.js";

async function readDictionaryBytes(parts, signal) {
  signal?.throwIfAborted();
  const file = await readOpfsFile(parts);
  signal?.throwIfAborted();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("ストーリー用の素材辞書がサイズ上限を超えています。");
  const bytes = await file.arrayBuffer();
  signal?.throwIfAborted();
  return new Uint8Array(bytes);
}

// Only a verified episode inventory can authorize reading the fixed entry page.
export async function withVerifiedStoryEntry({part, questId, verifiedQuestIds, ...options}, useEntry) {
  const checked = await boundary(() => JSON.parse(rustCore().story_entry_parameters(
    JSON.stringify(part), JSON.stringify(questId), JSON.stringify([...verifiedQuestIds]))));
  if (!checked.ok) return checked;
  const entry = checked.value;
  if (!entry.ok) return entry;
  const {basename, extension, sid, story_index:storyIndex} = entry.value;
  return withVerifiedStoryAsset({...options, basename, extension}, asset =>
    useEntry({...asset, sid, storyIndex}));
}

// Prepare the reference under the read lock and publish the result only after revalidation.
export async function withVerifiedStoryAsset({basename, extension, approvedPaths, localRevision, verifyFile, signal}, useAsset) {
  const attempt = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared", signal}, async () => {
    signal?.throwIfAborted();
    const {StoryDictionary} = rustCore();
    if (!StoryDictionary.supports_extension(extension)) return fail("ストーリー素材の拡張子に対応していません。");
    const build = selectedClientBuild();
    const active = build?.dictionary;
    if (!active || !await isActiveBuildWritable(build)) return fail("使用中の素材辞書を確認できません。");
    const revision = localRevision();
    const generation = BigInt(active.generation_id);
    const root = [...GENERATIONS_PATH, String(generation)];
    const manifest = await readDictionaryBytes([...root, manifestName], signal);
    const bytes = await readDictionaryBytes([...root, extension, FILENAME], signal);
    signal?.throwIfAborted();
    const dictionary = new StoryDictionary(bytes, extension, JSON.stringify(active), manifest, [...approvedPaths]);
    try {
      const files = new Map();
      const digests = Object.create(null);
      for (const path of dictionary.candidate_paths(basename, generation)) {
        signal?.throwIfAborted();
        const file = await readOpfsFileIfPresent(path.slice(2).split("/"));
        if (!file) continue;
        const recordedHash = await verifyStoredAsset(path, file, signal);
        signal?.throwIfAborted();
        const hash = recordedHash ?? await assetHash(file, signal);
        signal?.throwIfAborted();
        const verified = await verifyFile(file, path, hash);
        signal?.throwIfAborted();
        if (!verified.ok) return verified;
        files.set(path, file);
        digests[path] = hash.match(/../g).map(byte => Number.parseInt(byte, 16));
      }
      const verifiedDigests = JSON.stringify(digests);
      const reference = dictionary.resolve_verified_asset(basename, generation, BigInt(revision), verifiedDigests);
      try {
        signal?.throwIfAborted();
        if (!await isActiveBuildWritable(build)) return fail("使用中の素材辞書が変更されました。");
        signal?.throwIfAborted();
        const path = reference.path_if_current(generation, BigInt(localRevision()), verifiedDigests);
        const prepared = await useAsset({
          path, file:files.get(path), dictionaryGeneration:active.generation_id, localChangeRevision:revision,
        });
        signal?.throwIfAborted();
        if (!await isActiveBuildWritable(build)) return fail("使用中の素材辞書が変更されました。");
        signal?.throwIfAborted();
        reference.path_if_current(generation, BigInt(localRevision()), verifiedDigests);
        return ok(prepared);
      } finally {
        reference.free();
      }
    } finally {
      dictionary.free();
    }
  }));
  return attempt.ok ? attempt.value : attempt;
}
