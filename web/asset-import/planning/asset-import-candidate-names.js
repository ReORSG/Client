import {assetPolicy} from "../../shared/io.js";

export function inspectImportCandidates(sources) {
  const result = assetPolicy("inspectAssetImportCandidates", sources.map(({name, size}) => [name, size]));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export function addImportName(names, name) {
  const key = name.toLowerCase();
  names.set(key, (names.get(key) ?? 0) + 1);
}

export function isUniqueImportName(names, name) {
  return names.get(name.toLowerCase()) === 1;
}
