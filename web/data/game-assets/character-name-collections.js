import {assetPolicy, boundary, opfsDirectory, readDirectoryFile} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {DECODER} from "./game-assets-files.js";
import {verifyStoredAsset} from "../storage/asset-verification.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";

const rarityPaths = new WeakMap();

export async function readCharacterRarity(sceneAssets, characterId) {
  const requested = assetPolicy("characterRarityPath", characterId);
  if (!requested.ok) return undefined;
  const checked = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
    const generation = sceneAssets.dictionaryGenerationId;
    let index = rarityPaths.get(sceneAssets);
    if (!index || index.generation !== generation) {
      const dictionary = await sceneAssets.importDictionary("json");
      if (!dictionary || generation !== sceneAssets.dictionaryGenerationId) return undefined;
      const paths = assetPolicy("dictionaryReleasePathEntries", dictionary.text, "json");
      if (!paths.ok) return undefined;
      index = {generation, paths: new Set(paths.value.map(([, path]) => path))};
      rarityPaths.set(sceneAssets, index);
    }
    if (!index.paths.has(requested.value)) return undefined;
    const path = "./assets/" + requested.value;
    await requireSettledAssetOperations(path);
    const file = await sceneAssets.readFile(path.slice(2).split("/"));
    const limit = assetPolicy("jsonByteLimit");
    if (!limit.ok || file.size > limit.value) return undefined;
    await verifyStoredAsset(path, file);
    const rank = assetPolicy("characterCollectionRarity", DECODER.decode(await file.arrayBuffer()));
    return rank.ok && rank.value !== null ? rank.value : undefined;
  }));
  return checked.ok ? checked.value : undefined;
}

export async function readCharacterNameCollections() {
  const names = ["CUT", "STICK", "HIT", "SHOOT"];
  const unavailable = (exception, source) => {
    if (exception?.name !== "NotFoundError") reportError("CHARACTER_NAME_COLLECTION_READ_FAILED", {
      component:"game_assets", operation:"read_character_names", exception,
      detail:{source, diagnostic:"character_name_collection_unreadable"},
    });
    return "";
  };
  const read = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared"}, async () => {
    let directory;
    try {
      directory = await opfsDirectory(["assets", "memorial", "json", "collection"]);
    } catch (error) {
      unavailable(error, "collection_directory");
      return names.map(() => "");
    }
    const limit = assetPolicy("jsonByteLimit");
    return Promise.all(names.map(async name => {
      try {
        const file = await readDirectoryFile(directory, name + ".json");
        if (!limit.ok || file.size > limit.value) throw new Error("名称ファイルが大きすぎます。");
        return DECODER.decode(await file.arrayBuffer());
      }
      catch (error) { return unavailable(error, name.toLowerCase()); }
    }));
  }));
  if (read.ok) return read.value;
  unavailable(read.exception, "collection_lock");
  return names.map(() => "");
}
