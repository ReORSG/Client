const PAYLOAD_WINDOW = 4 * 1024 * 1024;
const MAX_PAYLOAD_WINDOWS = 4;

function readEnd(blob, offset, size) {
  const end = offset + size;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || !Number.isSafeInteger(end) ||
      offset < 0 || size < 0 || end > blob.size)
    throw Object.assign(new Error("ZIP slice exceeds the archive"), {supportCode:"ASSET_IMPORT_ZIP_INVALID"});
  return end;
}

// Cache bounded, aligned compressed ranges across independent entries. Keep
// pending reads shared as well, so concurrent writers do not open the same
// external Blob repeatedly. Each decoder gets its own small input buffer.
function cachedPayloadReader(archive, read) {
  const windows = new Map();
  async function window(start, signal) {
    for (;;) {
      signal?.throwIfAborted();
      const cached = windows.get(start);
      if (cached) {
        windows.delete(start);
        windows.set(start, cached);
        return cached.promise;
      }
      if (windows.size >= MAX_PAYLOAD_WINDOWS) {
        const available = [...windows].find(([, entry]) => !entry.pending);
        if (available) windows.delete(available[0]);
        else {
          await Promise.race([...windows.values()].map(entry => entry.promise.catch(() => {})));
          continue;
        }
      }
      const entry = {pending:true};
      entry.promise = read(archive, start, Math.min(PAYLOAD_WINDOW, archive.size - start), signal)
        .catch(error => { windows.delete(start); throw error; })
        .finally(() => { entry.pending = false; });
      windows.set(start, entry);
      return entry.promise;
    }
  }
  return async (offset, size, signal) => {
    signal?.throwIfAborted();
    readEnd(archive, offset, size);
    const output = new Uint8Array(size);
    for (let copied = 0; copied < size;) {
      // Aligned window start = floor(position / window size) * window size.
      const position = offset + copied;
      const start = Math.floor(position / PAYLOAD_WINDOW) * PAYLOAD_WINDOW;
      const bytes = await window(start, signal);
      signal?.throwIfAborted();
      const relative = position - start;
      const length = Math.min(size - copied, bytes.length - relative);
      output.set(bytes.subarray(relative, relative + length), copied);
      copied += length;
    }
    return output;
  };
}

export function createZipReader(core, {payloadArchive = null} = {}) {
  function metadata(method, bytes = new Uint8Array(), ...args) {
    const result = JSON.parse(core.zip_import_metadata(method, bytes, JSON.stringify(args)));
    if (!result.ok) throw Object.assign(new Error(result.error), {supportCode: "ASSET_IMPORT_ZIP_INVALID"});
    return result.value;
  }

  async function read(blob, offset, size, signal) {
    signal?.throwIfAborted();
    const end = readEnd(blob, offset, size);
    let data;
    try {
      data = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    } catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(new Error("ZIP source cannot be read", {cause: error}),
        {supportCode: "ASSET_IMPORT_SOURCE_UNAVAILABLE"});
    }
    signal?.throwIfAborted();
    if (data.length !== size) throw Object.assign(new Error("ZIP source changed while reading"),
      {supportCode: "ASSET_IMPORT_SOURCE_UNAVAILABLE"});
    return data;
  }

  let readPayload = payloadArchive && cachedPayloadReader(payloadArchive, read);
  let layout;

  async function readZipEntries(archive, signal, onFound = () => {}) {
    layout ??= metadata("layout");
    const tailSize = Math.min(archive.size, layout.endWindow);
    const tailStart = archive.size - tailSize;
    const tail = await read(archive, tailStart, tailSize, signal);
    const readRange = (offset, size) => {
      signal?.throwIfAborted();
      return offset >= tailStart && offset + size <= archive.size
        ? tail.subarray(offset - tailStart, offset - tailStart + size)
        : read(archive, offset, size, signal);
    };
    const end = metadata("end", tail, archive.size);
    const directory = end.zip64_offset === undefined ? end : metadata(
      "zip64", await readRange(end.zip64_offset, layout.zip64End), end.zip64_offset, end.locator_offset);
    let inspection;
    try {
      inspection = new core.ZipInspection(directory.offset, directory.size, directory.count);
      let completed = 0;
      onFound(completed, directory.count);
      for (let request = JSON.parse(inspection.next_read()); request; request = JSON.parse(inspection.next_read())) {
        const bytes = await readRange(request.offset, request.size);
        const count = inspection.push(bytes);
        signal?.throwIfAborted();
        if (count !== completed) {
          completed = count;
          onFound(completed, directory.count);
        }
      }
      signal?.throwIfAborted();
      return JSON.parse(inspection.finish());
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.supportCode) throw error;
      throw Object.assign(new Error(String(error), {cause:error}), {supportCode:"ASSET_IMPORT_ZIP_INVALID"});
    } finally {
      inspection?.free();
    }
  }

  async function streamZipEntry(archive, {entry, dataOffset}, signal, use) {
    const decoder = new (core.ZipImportDecoder)(entry.method, entry.compressed, entry.uncompressed, entry.crc);
    try {
      layout ??= metadata("layout");
      const {chunkSize} = layout;
      while (!decoder.ended()) {
        const offset = decoder.consumed();
        const remaining = Math.min(chunkSize, entry.compressed - offset);
        const input = readPayload && archive === payloadArchive && entry.compressed < PAYLOAD_WINDOW
          ? await readPayload(dataOffset + offset, remaining, signal)
          : await read(archive, dataOffset + offset, remaining, signal);
        let consumed;
        do {
          signal?.throwIfAborted();
          consumed = decoder.consumed() - offset;
          let output;
          try {
            output = decoder.push(input.subarray(consumed));
          } catch (error) {
            throw Object.assign(new Error(String(error), {cause: error}),
              {supportCode: "ASSET_IMPORT_ZIP_ENTRY_INVALID"});
          }
          if (output.length) await use(output);
        } while (!decoder.ended() && decoder.consumed() - offset < input.length);
      }
    } finally {
      decoder.free();
    }
  }

  return {readZipEntries, streamZipEntry, releasePayloadCache() { readPayload = null; }};
}
