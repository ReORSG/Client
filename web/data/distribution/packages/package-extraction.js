import {AssetSha256, PackageDecoder, package_layout, package_metadata} from "./distribution_decoder.js";

const MAX_COMPRESSED_SIZE = 20 * 1024 * 1024;
const MAX_EXPANDED_SIZE = 64 * 1024 * 1024;
const sha256 = /^[a-f0-9]{64}$/;

function failure(stage, message) {
  return Object.assign(new Error(message), {stage});
}

function validPath(path) {
  return typeof path === "string" && !/[\\:?#%\p{Cc}]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

async function read(file, offset, length) {
  if (!Number.isSafeInteger(offset + length) || offset < 0 || length < 0 || offset + length > file.size)
    throw new Error("ZIP record exceeds the archive");
  const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  if (bytes.length !== length) throw new Error("ZIP file changed during extraction");
  return bytes;
}

function metadata(method, bytes, ...args) {
  return JSON.parse(package_metadata(method, bytes, JSON.stringify(args)));
}

async function record(file, offset, headerSize, method, limit) {
  if (offset + headerSize > limit) throw new Error("Truncated ZIP header");
  const header = await read(file, offset, headerSize);
  const size = metadata(method, header);
  if (offset + size > limit) throw new Error("Truncated ZIP record");
  return size === headerSize ? header : read(file, offset, size);
}

async function digestFile(file, chunkSize, checkCancelled) {
  const hash = new AssetSha256();
  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      checkCancelled();
      hash.push(await read(file, offset, Math.min(chunkSize, file.size - offset)));
    }
    return hash.hex();
  } finally {
    hash.free();
  }
}

function checkedMembers(descriptor, files) {
  const members = new Map();
  let size = 0;
  if (!Array.isArray(files) || !files.length) throw new Error("The package must contain inventory entries");
  for (const entry of files) {
    const path = entry.path?.startsWith("./") ? entry.path.slice(2) : entry.path;
    if (!validPath(path) || members.has(path) || !Number.isSafeInteger(entry.size_bytes) ||
        entry.size_bytes < 0 || !sha256.test(entry.sha256))
      throw new Error("Invalid package inventory entry");
    size += entry.size_bytes;
    if (size > MAX_EXPANDED_SIZE) throw new Error("Package inventory exceeds its expanded size limit");
    members.set(path, entry);
  }
  if (descriptor.uncompressed_size_bytes !== size) throw new Error("Package inventory size does not match");
  return members;
}

async function planExtraction(file, layout, members, checkCancelled) {
  const tail = await read(file, file.size - layout.endSize, layout.endSize);
  const directory = metadata("end", tail, file.size);
  if (directory.count !== members.size) throw new Error("Unexpected ZIP entry count");
  const directoryEnd = directory.offset + directory.size;
  let centralOffset = directory.offset;
  let localOffset = 0;
  const entries = [];
  for (const [path, expected] of members) {
    checkCancelled();
    const central = await record(file, centralOffset, layout.centralHeader, "centralSize", directoryEnd);
    centralOffset += central.length;
    const entry = metadata("central", central);
    if (entry.path !== path || entry.header !== localOffset || entry.uncompressed !== expected.size_bytes)
      throw new Error("ZIP entry disagrees with the package inventory");
    const local = await record(file, entry.header, layout.localHeader, "localSize", directory.offset);
    const location = metadata("local", local, entry, directory.offset);
    localOffset = location.end;
    entries.push({entry, location, expected});
  }
  if (centralOffset !== directoryEnd || localOffset !== directory.offset)
    throw new Error("ZIP contains unlisted data");
  return entries;
}

async function unpackFile(archive, planned, root, chunkSize, checkCancelled) {
  const {entry, location, expected} = planned;
  const parts = entry.path.split("/");
  const name = parts.pop();
  let parent = root;
  for (const part of parts) parent = await parent.getDirectoryHandle(part, {create:true});
  const handle = await parent.getFileHandle(name, {create:true});
  const decoder = new PackageDecoder(entry.method, entry.compressed, entry.uncompressed, entry.crc);
  let writer;
  try {
    writer = await handle.createWritable();
    let input = new Uint8Array();
    let nextRead = 0;
    while (!decoder.ended()) {
      checkCancelled();
      if (decoder.consumed() === nextRead) {
        const size = Math.min(chunkSize, entry.compressed - nextRead);
        input = await read(archive, location.data + nextRead, size);
        nextRead += size;
      }
      const output = decoder.push(input.subarray(decoder.consumed() - (nextRead - input.length)));
      if (output.length) await writer.write(output);
    }
    await writer.close();
    writer = null;
  } finally {
    decoder.free();
    if (writer) await writer.abort();
  }
  const saved = await handle.getFile();
  if (saved.size !== expected.size_bytes || await digestFile(saved, chunkSize, checkCancelled) !== expected.sha256)
    throw failure("verify_expanded_file", "Expanded ZIP file does not match the manifest");
}

export async function extractPackage(archive, descriptor, files, root, {progress, checkCancelled}) {
  if (!Number.isSafeInteger(descriptor.size_bytes) || descriptor.size_bytes < 1 ||
      descriptor.size_bytes > MAX_COMPRESSED_SIZE || archive.size !== descriptor.size_bytes)
    throw failure("verify_package_size", "ZIP size does not match the manifest");
  const layout = JSON.parse(package_layout());
  if (!sha256.test(descriptor.sha256) ||
      await digestFile(archive, layout.chunkSize, checkCancelled) !== descriptor.sha256)
    throw failure("verify_package_hash", "ZIP SHA-256 does not match the manifest");
  checkCancelled();
  let entries;
  try {
    entries = await planExtraction(archive, layout, checkedMembers(descriptor, files), checkCancelled);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw failure("inspect_package", String(error?.message ?? error));
  }
  let count = 0;
  let bytes = 0;
  for (const planned of entries) {
    checkCancelled();
    try {
      await unpackFile(archive, planned, root, layout.chunkSize, checkCancelled);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        stage:error?.stage ?? "expand_package_file", path:planned.entry.path,
      });
    }
    count++;
    bytes += planned.expected.size_bytes;
    progress({count, bytes});
  }
  checkCancelled();
}
