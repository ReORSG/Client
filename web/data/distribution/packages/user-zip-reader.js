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

  async function record(blob, offset, headerSize, sizeMethod, limit, signal) {
    if (offset + headerSize > limit) throw new Error("Truncated ZIP record");
    const header = await read(blob, offset, headerSize, signal);
    const size = metadata(sizeMethod, header);
    if (offset + size > limit) throw new Error("Truncated ZIP record fields");
    const full = new Uint8Array(size);
    full.set(header);
    full.set(await read(blob, offset + headerSize, size - headerSize, signal), headerSize);
    return full;
  }

  async function readZipEntries(archive, signal, onFound = () => {}) {
    const layout = metadata("layout");
    const tailSize = Math.min(archive.size, layout.endWindow);
    const tail = await read(archive, archive.size - tailSize, tailSize, signal);
    const end = metadata("end", tail, archive.size);
    const directory = end.zip64_offset === undefined ? end : metadata(
      "zip64", await read(archive, end.zip64_offset, layout.zip64End, signal), end.zip64_offset, end.locator_offset);
    const entries = [];
    const directoryEnd = directory.offset + directory.size;
    let offset = directory.offset;
    for (let index = 0; index < directory.count; index++) {
      const central = await record(archive, offset, layout.centralHeader, "centralSize", directoryEnd, signal);
      offset += central.length;
      const entry = metadata("central", central);
      const local = await record(archive, entry.header, layout.localHeader, "localSize", directory.offset, signal);
      const location = metadata("local", local, entry, directory.offset);
      let recordEnd = location.end;
      if (location.descriptor) {
        const descriptor = await read(archive, recordEnd, Math.min(layout.descriptorMax, directory.offset - recordEnd), signal);
        recordEnd += metadata("descriptor", descriptor, entry, location.zip64);
      }
      entries.push({entry, dataOffset: location.data, recordEnd});
      onFound(entries.length, directory.count);
    }
    if (offset !== directoryEnd) throw new Error("ZIP central directory size does not match its entries");
    const order = metadata("order", new Uint8Array(),
      entries.map(({entry, recordEnd}) => [entry.path, entry.header, recordEnd]), directory.offset);
    return order.map(index => entries[index]).filter(({entry}) => !entry.directory);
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
