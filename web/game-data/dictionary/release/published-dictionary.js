import {assetPolicy} from "../../../shared/io.js";
import {dictionaryText, GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";

export async function verifyPublishedDictionary(active, readFile) {
  const root = [...GENERATIONS_PATH, String(active.generation_id)];
  const paths = new Map();
  let path = [...root, "asset_dictionary_manifest.json"];
  const readStored = async parts => {
    try {
      return await readFile(parts);
    } catch (error) {
      const supportCode = error.name === "NotFoundError" ? "ASSET_DICTIONARY_MISSING" : "ASSET_DICTIONARY_READ_FAILED";
      throw Object.assign(new Error(error.message, {cause:error}), {supportCode});
    }
  };
  try {
    const text = await dictionaryText(await readStored(path), {sha256:active.manifest_sha256});
    const checked = assetPolicy("storedDictionaryManifest", text, active);
    if (!checked.ok) throw new Error(checked.error);
    for (const file of checked.value) {
      const parts = file.path.split("/");
      path = [...root, ...parts];
      const content = await dictionaryText(await readStored(path), file);
      const dictionary = assetPolicy("dictionaryReleasePathEntries", content, parts[0], active.dictionary_schema_version);
      if (!dictionary.ok) throw new Error(dictionary.error);
      for (const [key, destination] of dictionary.value) {
        if (paths.has(key)) throw new Error("invalid_or_duplicate_dictionary_path");
        paths.set(key, destination);
      }
    }
    return paths;
  } catch (error) {
    const code = error.supportCode ?? "ASSET_DICTIONARY_INVALID";
    const assetPath = path.join("/");
    throw Object.assign(new Error("配布辞書を検証できません: " + assetPath + "（" + error.message + "）",
      {cause:error}), {supportCode:code, assetPath});
  }
}
