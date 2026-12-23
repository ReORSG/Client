import {assetPolicy} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {dictionaryText, FILENAME, GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";
import {verifyPublishedDictionary} from "../release/published-dictionary.js";

export const RUNTIME_DICTIONARY_EXTENSIONS = Object.freeze(["png","jpg","hca","usm","plist","exportjson"]);

export function releaseRuntimeDictionary(dictionary) {
  dictionary?.audio?.free?.();
  dictionary?.references?.free?.();
}

export async function readRuntimeDictionarySnapshot(readFile, {active, localAssetSource}) {
  const publishedPaths = active?.dictionary_version !== undefined
    ? await verifyPublishedDictionary(active, readFile) : new Map();
  const dictionaries = new Map();
  try {
    for (const extension of RUNTIME_DICTIONARY_EXTENSIONS) {
      dictionaries.set(extension, await readRuntimeDictionary(readFile, extension, {active, localAssetSource}));
    }
    return {dictionaries, publishedPaths};
  } catch (error) {
    for (const dictionary of dictionaries.values()) releaseRuntimeDictionary(dictionary);
    throw error;
  }
}

export async function readRuntimeDictionary(readFile, extension, {optional = false, active = null, localAssetSource = false} = {}) {
  const key = extension.toLowerCase();
  const directory = active ? [...GENERATIONS_PATH, String(active.generation_id)] : ["assets", "dict"];
  const path = [...directory, key, FILENAME];
  const assetPath = path.join("/");
  let dictionary;
  try {dictionary=await readFile(path);}
  catch(error){
    if(error.name==="NotFoundError"){
      if(optional)return null;
      const message = localAssetSource
        ? "素材辞書が見つかりません: Client/" + assetPath
        : "素材辞書がブラウザー内の保存領域（OPFS）にありません: " + assetPath;
      throw Object.assign(new Error(message, {cause: error}), {supportCode:"ASSET_DICTIONARY_MISSING", assetPath});
    }
    throw Object.assign(new Error("素材辞書を読み込めません: " + assetPath, {cause: error}),
      {supportCode:"ASSET_DICTIONARY_READ_FAILED", assetPath});
  }
  try {
    const text = await dictionaryText(dictionary, active?.files[key]);
    if (key === "hca") {
      const audio = new (rustCore().AudioDictionaryIndex)(text, active?.dictionary_schema_version);
      const {paths, canonicalOverrides} = JSON.parse(audio.runtime_paths());
      try {
        const references = new (rustCore().SceneReferenceIndex)(text, key, active?.dictionary_schema_version);
        return {paths:new Set(paths), canonicalOverrides, effects:null, audio, references};
      } catch (error) { audio.free(); throw error; }
    }
    const result = assetPolicy("runtimeDictionaryText", text, key, active?.dictionary_schema_version ?? null);
    if (!result.ok) throw new Error(result.error);
    return {paths:new Set(result.value.paths), canonicalOverrides:result.value.canonicalOverrides,
      uniqueImageNames:result.value.uniqueImageNames,
      effects:key === "exportjson" ? new Map(Object.entries(result.value.effects)) : null,
      audio:null, references:new (rustCore().SceneReferenceIndex)(text, key, active?.dictionary_schema_version)};
  }
  catch(error){
    const unreadable = error.supportCode === "ASSET_DICTIONARY_READ_FAILED";
    const message = unreadable ? "素材辞書を読み込めません: " : "素材辞書の内容が不正です: ";
    throw Object.assign(new Error(message + assetPath + "（" + error.message + "）", {cause:error}),
      {supportCode:unreadable ? error.supportCode : "ASSET_DICTIONARY_INVALID", assetPath});
  }
}
