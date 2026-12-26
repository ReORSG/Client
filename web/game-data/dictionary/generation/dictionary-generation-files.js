import {assetPolicy, boundary, digest, writeFile} from "../../../shared/io.js";

export const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
export const FILENAME = "assets_dict.json";
const GENERATION_MANIFEST = "asset_dictionary_manifest.json";
export const GENERATIONS_PATH = ["assets", "dict", "generations"];

export async function dictionaryText(file, expected) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("AssetDictionary exceeds the JSON size limit");
  if (expected?.size_bytes !== undefined && file.size !== expected.size_bytes) throw new Error("AssetDictionary size mismatch");
  const read = await boundary(() => file.arrayBuffer());
  if (!read.ok) throw Object.assign(new Error("AssetDictionary content could not be read", {cause:read.exception}),
    {supportCode:"ASSET_DICTIONARY_READ_FAILED"});
  const bytes = read.value;
  if (expected && await digest(bytes) !== expected.sha256) throw new Error("AssetDictionary SHA-256 mismatch");
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

export async function readGenerationDictionaryText(active, extension, readFile) {
  const root = [...GENERATIONS_PATH, String(active.generation_id)];
  let expected = active.files[extension];
  if (!expected) {
    const manifest = await dictionaryText(await readFile([...root, GENERATION_MANIFEST]),
      {sha256:active.manifest_sha256});
    const auxiliary = assetPolicy("storedDictionaryManifest", manifest, active);
    if (!auxiliary.ok) throw new Error(auxiliary.error);
    expected = auxiliary.value.find(file => file.path === `${extension}/${FILENAME}`);
    if (!expected) throw new Error("unavailable_dictionary_extension");
  }
  return dictionaryText(await readFile([...root, extension, FILENAME]), expected);
}

export async function readVerifiedDictionary(directory, extension, metadata) {
  const source = await directory.getDirectoryHandle(extension);
  const file = await (await source.getFileHandle(FILENAME)).getFile();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value)
    throw Object.assign(new Error(`Dictionary generation exceeds the JSON size limit: ${extension}`),
      {name:"DictionaryIntegrityError"});
  if (file.size !== metadata.sizeBytes)
    throw Object.assign(new Error(`Dictionary generation size mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength !== metadata.sizeBytes)
    throw Object.assign(new Error(`Dictionary generation size mismatch: ${extension}`), {name:"DictionaryIntegrityError"});
  if (await digest(bytes) !== metadata.sha256)
    throw Object.assign(new Error(`Dictionary generation SHA-256 mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
  return bytes;
}

export async function writeVerifiedDictionary(generation, key, bytes, metadata) {
  const directory = await generation.getDirectoryHandle(key, {create: true});
  await writeFile(directory, FILENAME, bytes);
  await readVerifiedDictionary(generation, key, metadata);
}
