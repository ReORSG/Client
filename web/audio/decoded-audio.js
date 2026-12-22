import {rustCore} from "../shared/rust-core.js";
import {boundary, opfsDirectory, readDirectoryFile, writeFile} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {generation, guardedWrite} from "../data/storage/offline-store.js";
import {HcaWorker} from "./decode-worker-client.js";

const CACHE_PATH = ["cache", "temp", "decode"];
const CACHE_FILE = "keys.json";
const PENDING_CACHE_FILE = "keys.pending.json";

function cachePolicy(method, ...args) {
  const result = JSON.parse(rustCore().audio_cache(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function keyCache() {
  try {
    const directory = await opfsDirectory(CACHE_PATH);
    const file = await (await directory.getFileHandle(CACHE_FILE)).getFile();
    return cachePolicy("normalize", await file.text());
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
    return cachePolicy("normalize", "");
  }
}

async function cachedKey(id, filename, hash) {
  const read = await boundary(keyCache);
  if (read.ok) return cachePolicy("select", read.value, id, filename, hash);
  reportError("HCA_KEY_CACHE_READ_FAILED", {component:"audio", operation:"read_key_cache",
    exception:read.exception});
  return "";
}

async function saveKey(epoch, id, filename, hash, key, expected) {
  if (!navigator.locks) return;
  const saved = await guardedWrite(epoch, () => navigator.locks.request("reorsg-hca-key-cache", async () => {
    const value = cachePolicy("update", await keyCache(), id, filename, hash, key, expected);
    if (value === null) return;
    const directory = await opfsDirectory(CACHE_PATH, true);
    const expectedText = JSON.stringify(value);
    try {
      await writeFile(directory, PENDING_CACHE_FILE, expectedText);
      const staged = await readDirectoryFile(directory, PENDING_CACHE_FILE);
      if (await staged.text() !== expectedText)
        throw new Error("音声鍵キャッシュの一時書込みを確認できません。");
      // createWritable publishes the validated contents only when its stream closes.
      await writeFile(directory, CACHE_FILE, expectedText);
    } finally {
      try { await directory.removeEntry(PENDING_CACHE_FILE); }
      catch (exception) {
        if (exception.name !== "NotFoundError")
          reportError("HCA_KEY_CACHE_CLEANUP_FAILED", {component:"audio", operation:"clear_key_stage", exception});
      }
    }
    return {ok: true};
  }));
  if (saved && !saved.ok)
    reportError("HCA_KEY_CACHE_WRITE_FAILED", {component:"audio", operation:"save_key_cache",
      exception:saved.exception, detail:{diagnostic:saved.reason ?? (saved.kind === "storage_full"
        ? "insufficient_storage" : "key_cache_write_failed")}});
}

export async function prepareDecodedAudio(bytes, hash, filename, codec, {persistKey = true, signal, cachePcm} = {}) {
  signal?.throwIfAborted();
  const usesKeyCache = codec === undefined || codec === "hca";
  const writeKey = usesKeyCache && persistKey;
  const epoch = writeKey ? await generation() : null;
  const id = usesKeyCache ? cachePolicy("id", filename, hash) : null;
  const cached = usesKeyCache ? await cachedKey(id, filename, hash) : "";
  signal?.throwIfAborted();
  const worker = new HcaWorker();
  try {
    const copy = bytes.slice(0);
    const info = await worker.request("open", {bytes: copy, cachedKey: cached, codec}, [copy], signal);
    const buffers = cachePcm ? await decodeEffectBuffers(worker, info.sampleRate, cachePcm, signal) : null;
    if (!buffers) await worker.request("validate", {}, [], signal);
    signal?.throwIfAborted();
    if (writeKey && info.verifiedKey) await saveKey(epoch, id, filename, hash, info.verifiedKey);
    else if (writeKey && cached) await saveKey(epoch, id, filename, hash, null, cached);
    if (buffers) return {hash, sampleRate:info.sampleRate, channels:info.channels, buffers};
    return {
      hash, sampleRate: info.sampleRate, channels: info.channels,
      dispose() { /* Immutable compressed bytes are released when all Scene/playback references are gone. */ },
      async open(openSignal) {
        openSignal?.throwIfAborted();
        const session = new HcaWorker();
        const copy = bytes.slice(0);
        try {
          await session.request("open", {bytes: copy, cachedKey: info.verifiedKey, codec}, [copy], openSignal);
          return session;
        } catch (error) {
          session.close();
          throw error;
        }
      },
    };
  } catch (error) {
    if (!signal?.aborted && writeKey && cached && error?.supportCode === "key_not_found")
      await saveKey(epoch, id, filename, hash, null, cached);
    throw error;
  } finally {
    worker.close();
  }
}

async function decodeEffectBuffers(worker, rate, cachePcm, signal) {
  const buffers = [];
  while (true) {
    signal?.throwIfAborted();
    const {pcm, eof} = await worker.request("pull", {}, [], signal);
    validatePcm(pcm, rate);
    if (pcm.length) buffers.push(cachePcm(pcm, rate));
    else if (!eof) throw new Error("Empty audio chunk before end of stream");
    if (eof) break;
  }
  if (!buffers.length) throw new Error("Empty sound effect");
  return buffers;
}

export function validatePcm(pcm, rate) {
  if (!(pcm instanceof Float32Array) || typeof rate !== "number" || !rustCore().validate_audio_pcm(pcm, rate))
    throw new Error("Invalid worker PCM");
}
