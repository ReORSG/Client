import {digest, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../../shared/io.js";
import {selectedClientBuild} from "../../../distribution/build/runtime/client-build-storage.js";
import {dictionaryText} from "./dictionary-generation-files.js";
import {policy} from "../runtime/dictionary-policy.js";

export const ACTIVE_RECORD_FILENAME = "active.json";
export const ACTIVE_DICTIONARY_PATH = "./assets/dict/active.json";

export async function readRuntimeDictionaryPointer(readFile) {
  const path = ["assets", "dict", ACTIVE_RECORD_FILENAME];
  let file;
  try {
    file = await readFile(path);
  } catch (error) {
    const failure = new Error("OPFS の素材辞書の有効世代を読み込めません: " + path.join("/") + "（" + error.message + "）", {cause: error});
    failure.name = error.name;
    failure.supportCode = error.name === "NotFoundError" ? "ASSET_DICTIONARY_MISSING" : "ASSET_DICTIONARY_READ_FAILED";
    throw failure;
  }
  try {
    return policy("dictionaryGeneration", await dictionaryText(file));
  } catch (error) {
    throw Object.assign(new Error("素材辞書の保存情報が不正です: " + error.message, {cause: error}),
      {supportCode: "ASSET_DICTIONARY_INVALID"});
  }
}

// The caller holds the asset writer locks and has verified the durable Active reference.
export async function syncDictionaryPointer(record, signal) {
  signal?.throwIfAborted();
  const checked = policy("dictionaryGeneration", JSON.stringify(record));
  const directory = ["assets", "dict"];
  const path = [...directory, ACTIVE_RECORD_FILENAME];
  const bytes = new TextEncoder().encode(JSON.stringify(checked));
  const expected = await digest(bytes);
  const matches = async () => {
    const file = await readOpfsFileIfPresent(path);
    if (file?.size !== bytes.byteLength) return false;
    let stored;
    try {
      stored = await file.arrayBuffer();
    } catch (error) {
      if (error.name === "NotFoundError") return false;
      throw error;
    }
    return await digest(stored) === expected;
  };
  const alreadyCurrent = await matches();
  signal?.throwIfAborted();
  if (alreadyCurrent) return;
  const target = await opfsDirectory(directory);
  signal?.throwIfAborted();
  await writeFile(target, ACTIVE_RECORD_FILENAME, bytes, () => signal?.throwIfAborted());
  const confirmed = await matches();
  signal?.throwIfAborted();
  if (!confirmed)
    throw Object.assign(new Error("使用中の素材辞書の参照情報を保存後に確認できませんでした。"),
      {supportCode:"DICTIONARY_POINTER_SYNC_FAILED", assetPath:ACTIVE_DICTIONARY_PATH});
}

export async function readActiveRecord(directory) {
  const build = selectedClientBuild();
  if (build) return policy("dictionaryGeneration", JSON.stringify(build.dictionary));
  let handle;
  try {
    handle = await directory.getFileHandle(ACTIVE_RECORD_FILENAME);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  const file = await handle.getFile();
  if (file.size > policy("jsonByteLimit")) throw new Error("Dictionary active record exceeds the size limit");
  return policy("dictionaryGeneration", new TextDecoder("utf-8", {fatal: true}).decode(await file.arrayBuffer()));
}
