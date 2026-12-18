export function createZipReader(core) {
  function metadata(method, bytes = new Uint8Array(), ...args) {
    const result = JSON.parse(core.zip_import_metadata(method, bytes, JSON.stringify(args)));
    if (!result.ok) throw Object.assign(new Error(result.error), {supportCode: "ASSET_IMPORT_ZIP_INVALID"});
    return result.value;
  }

  async function read(blob, offset, size, signal) {
    signal?.throwIfAborted();
    const end = offset + size;
    if (!Number.isSafeInteger(end) || offset < 0 || size < 0 || end > blob.size)
      throw Object.assign(new Error("ZIP slice exceeds the archive"), {supportCode: "ASSET_IMPORT_ZIP_INVALID"});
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

  async function readZipEntries(archive, signal, onFound = () => {}) {
    const layout = metadata("layout");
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
      const {chunkSize} = metadata("layout");
      while (!decoder.ended()) {
        const offset = decoder.consumed();
        const remaining = Math.min(chunkSize, entry.compressed - offset);
        const input = await read(archive, dataOffset + offset, remaining, signal);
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

  return {readZipEntries, streamZipEntry};
}
