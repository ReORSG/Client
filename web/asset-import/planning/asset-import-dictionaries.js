import {assetPolicy} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";

export function dictionaryGenerationChanged() {
  return Object.assign(new Error("Asset dictionary generation changed"),
    {supportCode: "ASSET_IMPORT_DICTIONARY_CHANGED"});
}

export function createAssetImportDictionaries(sceneAssets, generation) {
  const indexes = new Map();
  const loading = new Map();
  const readDictionary = async extension => {
    const key = extension.toLowerCase();
    if (indexes.has(key)) return indexes.get(key);
    if (!loading.has(key)) loading.set(key, (async () => {
      const dictionary = await sceneAssets.importDictionary(key);
      if ((dictionary?.generationId ?? null) !== generation)
        throw dictionaryGenerationChanged();
      const entry = dictionary && {
        generationId: dictionary.generationId,
        index: new (rustCore().AssetImportIndex)(dictionary.text, key, dictionary.schema),
      };
      indexes.set(key, entry);
      return entry;
    })().finally(() => loading.delete(key)));
    return loading.get(key);
  };
  return {
    readDictionary,
    async requireDirectDestinations(expected, entries) {
      if (expected !== await sceneAssets.assetImportDictionaryGeneration())
        throw dictionaryGenerationChanged();
      for (const {file, item, paths, group} of entries) {
        const dictionary = await readDictionary(file.name.split(".").at(-1));
        const match = item.state === "ready"
          ? dictionary && dictionaryPlan(dictionary, file, item.content_sha256, group)
          : dictionary && dictionaryPreflight(dictionary, file.name, file.size);
        if (!match?.ok || match.value.status !== "matched" || (match.value.group ?? null) !== group ||
            match.value.paths.length !== paths.length ||
            paths.some(path => !match.value.paths.includes(path.slice("./assets/".length))))
          throw new Error("直接配置先を素材辞書で再確認できません。");
      }
    },
    dispose() {
      for (const dictionary of indexes.values()) dictionary?.index.free();
    },
  };
}

export function dictionaryPlan(dictionary, file, hash, group) {
  return dictionary?.index
    ? JSON.parse(dictionary.index.plan(JSON.stringify([file.name, file.size, hash, group])))
    : assetPolicy("dictionaryImportPlan", dictionary?.text ?? '{"directories":[],"files":{},"hash_groups":{}}', file.name, file.size, hash, group, dictionary?.schema ?? null);
}

export function dictionaryPreflight(dictionary, name, size) {
  return JSON.parse(dictionary.index.preflight(JSON.stringify([name, size])));
}
