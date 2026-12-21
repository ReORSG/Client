import {rustCore} from "../../shared/rust-core.js";

export const CHUNK_BYTES = 1 << 20;

async function readChunks(file, signal, use) {
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
    signal?.throwIfAborted();
    const end = Math.min(file.size, offset + CHUNK_BYTES);
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    if (bytes.length !== end - offset) throw new Error("Asset source changed while reading");
    signal?.throwIfAborted();
    await use(bytes);
  }
}

export async function assetHash(file, signal) {
  if (!file) return null;
  const hash = new (rustCore().AssetSha256)();
  try {
    await readChunks(file, signal, bytes => hash.push(bytes));
    return hash.hex();
  } finally {
    hash.free();
  }
}

export async function assetMatches(file, size, sha256, signal) {
  return file.size === size && await assetHash(file, signal) === sha256;
}

export async function writeAssetBlob(directory, name, file, signal, expectedHash) {
  const handle = await directory.getFileHandle(name, {create: true});
  return {handle, hash: await writeAssetHandle(handle, file, signal, expectedHash)};
}

export async function writeAssetBuffer(directory, name, buffer, signal, expectedHash) {
  const source = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer);
  // Snapshot before opening the file so callers cannot change later chunks during a write.
  const snapshot = source.slice();
  const handle = await directory.getFileHandle(name, {create:true});
  const hash = await writeAssetStream(handle, async use => {
    for (let offset = 0; offset < snapshot.length; offset += CHUNK_BYTES) {
      signal?.throwIfAborted();
      // Some OPFS writers consume the backing buffer rather than the view's byte range.
      await use(snapshot.slice(offset, offset + CHUNK_BYTES));
    }
  }, signal, expectedHash);
  return {handle, hash};
}

export function writeAssetHandle(handle, file, signal, expectedHash) {
  return writeAssetStream(handle, use => readChunks(file, signal, use), signal, expectedHash);
}

export function writeAssetSource(handle, source, signal) {
  return source.streamChunks
    ? writeAssetStream(handle, use => source.streamChunks(signal, use), signal)
    : writeAssetHandle(handle, source, signal);
}

export async function writeAssetStream(handle, stream, signal, expectedHash) {
  const writer = await handle.createWritable();
  const hash = new (rustCore().AssetSha256)();
  try {
    await stream(async bytes => {
      hash.push(bytes);
      await writer.write(bytes);
    });
    signal?.throwIfAborted();
    const writtenHash = hash.hex();
    if (expectedHash !== undefined && writtenHash !== expectedHash) {
      throw Object.assign(new Error("書込み中に素材の内容が変化しました。"), {supportCode:"ASSET_WRITE_HASH_MISMATCH"});
    }
    await writer.close();
    return writtenHash;
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      throw Object.assign(new AggregateError([error, abortError], error.message), {ioStopUnconfirmed: true});
    }
    throw error;
  } finally {
    hash.free();
  }
}
