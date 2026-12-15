import {assetPolicy, digest, writeFile} from "../../shared/io.js";

export const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
export const FILENAME = "assets_dict.json";
export const GENERATIONS_PATH = ["assets", "dict", "generations"];

export async function dictionaryText(file, expected) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("AssetDictionary exceeds the JSON size limit");
  if (expected?.size_bytes !== undefined && file.size !== expected.size_bytes) throw new Error("AssetDictionary size mismatch");
  const bytes = await file.arrayBuffer();
  if (expected && await digest(bytes) !== expected.sha256) throw new Error("AssetDictionary SHA-256 mismatch");
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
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
