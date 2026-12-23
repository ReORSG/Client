import {digest, fetchBytes, opfsDirectory, writeFile} from "../../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../../../storage/offline-store.js";
import {verifyAssetWriterStopped} from "../../../storage/asset-writer-state.js";
import {managedAssetInventory, managedAssetMarker} from "../../managed/managed-asset-paths.js";

import {policy} from "../runtime/dictionary-policy.js";
import {readActiveRecord} from "./dictionary-pointer.js";

import {EXTENSIONS, FILENAME, GENERATIONS_PATH, readVerifiedDictionary, writeVerifiedDictionary} from "./dictionary-generation-files.js";

const STAGING_PATH = ["cache", "temp", "asset_dictionary"];

async function downloadDictionary(path, limit, signal) {
  if (location.protocol !== "https:") throw new Error("Dictionary download requires HTTPS");
  const options = {networkOnly: true, limit, signal};
  let response = await fetchBytes(path, options);
  signal?.throwIfAborted();
  if (!response.ok && !response.diagnostic && ["network", "missing"].includes(response.kind)) {
    response = await fetchBytes(path, options);
    signal?.throwIfAborted();
  }
  if (!response.ok) throw new Error(`素材辞書を取得できません: ${path}（${response.error}）`);
  return response.value;
}

export async function stageDictionaryGeneration({validationLevel, digestListText, digestEntries, expectedDigests,
  signal, onProgress = () => {}, readSource = downloadDictionary}) {

  let expected;
  switch (validationLevel) {
    case "digest_verified":
      expected = expectedDigests ?? (digestEntries === undefined
        ? policy("dictionaryDigests", digestListText)
        : policy("dictionaryDigestEntries", digestEntries));
      break;
    case "schema_only":
      break;
    default:
      throw new Error("Invalid dictionary validation level");
  }

  const limit = policy("jsonByteLimit");
  const generationId = await allocateLocalId("generation_id");
  const staging = await opfsDirectory(STAGING_PATH, true);
  const name = String(generationId);
  const directory = await staging.getDirectoryHandle(name, {create: true});
  const files = {};
  try {
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const path = `assets/dict/${key}/${FILENAME}`;
      signal?.throwIfAborted();
      const bytes = await readSource(path, limit, signal);
      const sha256 = await digest(bytes);
      if (expected && sha256 !== expected[key]) throw new Error(`Dictionary SHA-256 mismatch: ${path}`);
      policy("dictionaryText", new TextDecoder("utf-8", {fatal: true}).decode(bytes), extension);

      const target = await directory.getDirectoryHandle(key, {create: true});
      await writeFile(target, FILENAME, bytes);
      const saved = await (await target.getFileHandle(FILENAME)).getFile();
      if (saved.size !== bytes.byteLength || await digest(await saved.arrayBuffer()) !== sha256)
        throw new Error(`Dictionary staging readback failed: ${path}`);
      files[key] = {sha256, sizeBytes: saved.size};
      onProgress("素材辞書を取得・検証中", Object.keys(files).length, EXTENSIONS.length);
      signal?.throwIfAborted();
    }
  } catch (error) {
    try {
      await staging.removeEntry(name, {recursive: true});
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message);
    }
    throw error;
  }
  return {generationId, validationLevel, files};
}

async function placeDictionaryGeneration(generation) {
  const name = String(generation.generationId);
  const staging = await opfsDirectory(STAGING_PATH);
  const source = await staging.getDirectoryHandle(name);
  const generations = await opfsDirectory(GENERATIONS_PATH, true);
  // Each call owns a newly allocated IndexedDB ID, including on retry.
  const target = await generations.getDirectoryHandle(name, {create: true});
  try {
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const metadata = generation.files[key];
      const bytes = await readVerifiedDictionary(source, key, metadata);
      await writeVerifiedDictionary(target, key, bytes, metadata);
    }
  } catch (error) {
    try {
      await generations.removeEntry(name, {recursive: true});
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message);
    }
    throw error;
  }
  await staging.removeEntry(name, {recursive: true});
}

export async function prepareDictionaryGeneration(options) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const generation = await stageDictionaryGeneration(options);
    await placeDictionaryGeneration(generation);
    return generation;
  });
}

export async function prepareVersionedDictionary(options) {
  await verifyAssetWriterStopped();
  const generation = await stageDictionaryGeneration(options);
  await placeDictionaryGeneration(generation);
  return generation;
}

export async function prepareDictionaryFromRevision(marker) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const inventory = await managedAssetInventory(marker);
    if (await activeDictionaryMatchesManifest(inventory.entries)) return null;
    const entries = new Map(inventory.entries.filter(entry => entry.kind === "asset_dictionary")
      .map(entry => [entry.path.slice(2), entry]));
    const markerName = "staged-dictionary.json";
    const existing = await managedAssetMarker(inventory.directory, markerName);
    if (existing && await dictionaryRevisionIntact(existing, inventory.entries)) return existing;
    const digestEntries = [...entries.values()].map(entry => ({
      path:entry.path.slice("./assets/dict/".length), sha256:entry.sha256,
    }));
    const generation = await stageDictionaryGeneration({validationLevel:"digest_verified", digestEntries,
      async readSource(path, limit) {
        const entry = entries.get(path);
        if (!entry || entry.size_bytes > limit) throw new Error("辞書目録を確認できません: " + path);
        const file = await (await inventory.directory.getFileHandle(entry.sha256)).getFile();
        if (file.size !== entry.size_bytes) throw new Error("一時保存した辞書のサイズが一致しません: " + path);
        return file.arrayBuffer();
      }});
    await placeDictionaryGeneration(generation);
    await writeFile(inventory.directory, markerName, JSON.stringify(generation));
    return generation;
  });
}

async function dictionaryRevisionIntact(generation, entries) {
  if (!policy("stagedDictionaryMatchesManifest", generation, entries)) return false;
  try {
    const directory = await opfsDirectory([...GENERATIONS_PATH, String(generation.generationId)]);
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      await readVerifiedDictionary(directory, key, generation.files[key]);
    }
    return true;
  } catch (error) {
    if (error.name === "NotFoundError" || error.name === "DictionaryIntegrityError") return false;
    throw error;
  }
}

export async function activeDictionaryMatchesManifest(entries) {
  let directory;
  try {
    directory = await opfsDirectory(["assets", "dict"]);
  } catch (error) {
    if (error.name === "NotFoundError") return true;
    throw error;
  }
  const active = await readActiveRecord(directory);
  return active === null || policy("dictionaryMatchesManifest", active, entries);
}

// The static publisher holds both asset locks while checking and using this plan.
export async function repairActiveDictionaryGeneration() {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    let dictionary;
    try {
      dictionary = await opfsDirectory(["assets", "dict"]);
    } catch (error) {
      if (error.name === "NotFoundError") return false;
      throw error;
    }
    const active = await readActiveRecord(dictionary);
    if (!active) return false;
    const generation = await opfsDirectory([...GENERATIONS_PATH, String(active.generation_id)], true);
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const {sha256, size_bytes: sizeBytes} = active.files[key];
      const metadata = {sha256, sizeBytes};
      try {
        await readVerifiedDictionary(generation, key, metadata);
        continue;
      } catch (error) {
        if (!["NotFoundError", "DictionaryIntegrityError"].includes(error.name)) throw error;
      }
      const path = `assets/dict/${key}/${FILENAME}`;
      const bytes = await downloadDictionary(path, sizeBytes);
      if (bytes.byteLength !== sizeBytes || await digest(bytes) !== sha256)
        throw new Error(`有効な辞書世代と配布ファイルが一致しません: ${path}`);
      policy("dictionaryText", new TextDecoder("utf-8", {fatal: true}).decode(bytes), extension);
      await writeVerifiedDictionary(generation, key, bytes, metadata);
    }
    return true;
  });
}
