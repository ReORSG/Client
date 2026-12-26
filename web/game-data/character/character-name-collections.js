import {assetPolicy, boundary} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {DECODER} from "../catalog/game-assets-files.js";
import {readVerifiedAssetBytes} from "../../storage/asset-verification.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";

const collectionPaths = new WeakMap();
const names = ["CUT", "STICK", "HIT", "SHOOT"];
const MAX_COLLECTION_READS = 4;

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
  const paths = assetPolicy("dictionaryReleasePathEntries", dictionary.text, "json", dictionary.schema ?? null);
  if (!paths.ok) throw new Error(paths.error);
  const index = new Map(paths.value);
  collectionPaths.set(sceneAssets, {generation, paths:index});
  return index;
}

async function readCollection(sceneAssets, paths, relative, signal) {
  signal?.throwIfAborted();
  const key = assetPolicy("assetPathKey", relative);
  if (!key.ok) throw new Error(key.error);
  const canonical = paths?.get(key.value);
  if (!canonical) return "";
  const path = "./assets/" + canonical;
  await requireSettledAssetOperations(path);
  const file = await sceneAssets.readFile(path.slice(2).split("/"));
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("キャラクター表示用JSONが大きすぎます。");
  return DECODER.decode(await readVerifiedAssetBytes(path, file, signal));
}

async function readCollectionBatches(entries, read, signal) {
  for (let offset = 0; offset < entries.length; offset += MAX_COLLECTION_READS) {
    signal?.throwIfAborted();
    // Wait for every started read before the shared storage locks can be released.
    const batch = await Promise.allSettled(entries.slice(offset, offset + MAX_COLLECTION_READS).map(read));
    const failure = batch.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  signal?.throwIfAborted();
}

export async function readCharacterRarities(sceneAssets, characterIds,
  {storageLocked = false, propagateDictionaryReadFailure = false} = {}) {
  if (!sceneAssets) return new Map();
  const read = async () => {
    const paths = await activeCollectionPaths(sceneAssets);
    const requestedPaths = new Map();
    for (const id of characterIds) {
      const requested = assetPolicy("characterRarityPath", id);
      if (!requested.ok) continue;
      requestedPaths.set(id, requested.value);
    }
    const byPath = new Map();
    await readCollectionBatches([...new Set(requestedPaths.values())], async relative => {
      const checkedRank = await boundary(() => readCollection(sceneAssets, paths, relative));
      const rank = checkedRank.ok ? assetPolicy("characterCollectionRarity", checkedRank.value) : checkedRank;
      byPath.set(relative, rank.ok && rank.value !== null ? rank.value : undefined);
    });
    return new Map([...requestedPaths].map(([id, relative]) => [id, byPath.get(relative)]));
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
    await readCollectionBatches([...baseIds], async id => {
      signal?.throwIfAborted();
      const relative = assetPolicy("characterRarityPath", id);
      if (!relative.ok) throw new Error(relative.error);
      try {
        collections[id] = await readCollection(sceneAssets, paths, relative.value, signal);
      } catch (error) {
        if (error?.name !== "NotFoundError") throw error;
        // The Rust caller checks whether this base ID is required for its operation.
        collections[id] = "";
      }
    }, signal);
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
