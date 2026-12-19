import {assetPolicy, boundary} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {DECODER} from "./game-assets-files.js";
import {verifyStoredAsset} from "../storage/asset-verification.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";

const collectionPaths = new WeakMap();
const names = ["CUT", "STICK", "HIT", "SHOOT"];

function withCollectionReadLocks(read) {
  const shared = {mode:"shared"};
  // Import workers can share the I/O lock while their owner updates the collection.
  return navigator.locks.request("asset-storage-owner", shared, () =>
    navigator.locks.request("asset-storage-io", shared, read));
}

async function activeCollectionPaths(sceneAssets) {
  const generation = await sceneAssets.assetImportDictionaryGeneration();
  if (generation === null) return null;
  const cached = collectionPaths.get(sceneAssets);
  if (cached?.generation === generation) return cached.paths;
  const dictionary = await sceneAssets.importDictionary("json");
  if (dictionary?.generationId !== generation)
    throw Object.assign(new Error("キャラクター情報の読み込み中に素材辞書が変更されました。"),
      {supportCode:"CHARACTER_COLLECTION_DICTIONARY_CHANGED"});
  const paths = assetPolicy("dictionaryReleasePathEntries", dictionary.text, "json");
  if (!paths.ok) throw new Error(paths.error);
  const index = new Map(paths.value);
  collectionPaths.set(sceneAssets, {generation, paths:index});
  return index;
}

async function readCollection(sceneAssets, paths, relative) {
  const key = assetPolicy("assetPathKey", relative);
  if (!key.ok) throw new Error(key.error);
  const canonical = paths?.get(key.value);
  if (!canonical) return "";
  const path = "./assets/" + canonical;
  await requireSettledAssetOperations(path);
  const file = await sceneAssets.readFile(path.slice(2).split("/"));
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("キャラクター表示用JSONが大きすぎます。");
  await verifyStoredAsset(path, file);
  return DECODER.decode(await file.arrayBuffer());
}

export async function readCharacterRarities(sceneAssets, characterIds,
  {storageLocked = false, propagateDictionaryReadFailure = false} = {}) {
  if (!sceneAssets) return new Map();
  const read = async () => {
    const paths = await activeCollectionPaths(sceneAssets);
    const ranks = new Map();
    const byPath = new Map();
    for (const id of characterIds) {
      const requested = assetPolicy("characterRarityPath", id);
      if (!requested.ok) continue;
      if (!byPath.has(requested.value)) {
        const checkedRank = await boundary(() => readCollection(sceneAssets, paths, requested.value));
        const rank = checkedRank.ok ? assetPolicy("characterCollectionRarity", checkedRank.value) : checkedRank;
        byPath.set(requested.value, rank.ok && rank.value !== null ? rank.value : undefined);
      }
      ranks.set(id, byPath.get(requested.value));
    }
    return ranks;
  };
  const checked = await boundary(() => storageLocked ? read() : withCollectionReadLocks(read));
  if (checked.ok) return checked.value;
  if (propagateDictionaryReadFailure) throw checked.exception;
  return new Map();
}

export function readInitialOwnershipCollections(sceneAssets, baseIds, {storageLocked = false, signal} = {}) {
  const read = async () => {
    signal?.throwIfAborted();
    const paths = await activeCollectionPaths(sceneAssets);
    const collections = {};
    for (const id of baseIds) {
      signal?.throwIfAborted();
      const relative = assetPolicy("characterRarityPath", id);
      if (!relative.ok) throw new Error(relative.error);
      collections[id] = await readCollection(sceneAssets, paths, relative.value);
    }
    signal?.throwIfAborted();
    return collections;
  };
  return storageLocked ? read() : withCollectionReadLocks(read);
}

export async function readCharacterNameCollections(sceneAssets) {
  if (!sceneAssets) return names.map(() => "");
  const unavailable = (exception, source) => {
    if (exception?.name !== "NotFoundError") reportError("CHARACTER_NAME_COLLECTION_READ_FAILED", {
      component:"game_assets", operation:"read_character_names", exception,
      detail:{source, diagnostic:"character_name_collection_unreadable"},
    });
    return "";
  };
  const read = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
    const paths = await activeCollectionPaths(sceneAssets);
    return Promise.all(names.map(async name => {
      try {
        return await readCollection(sceneAssets, paths, `memorial/json/collection/${name}.json`);
      }
      catch (error) { return unavailable(error, name.toLowerCase()); }
    }));
  }));
  if (read.ok) return read.value;
  unavailable(read.exception, "collection_lock");
  return names.map(() => "");
}
