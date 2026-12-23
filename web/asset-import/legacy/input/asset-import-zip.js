import {allocateLocalId} from "../../../storage/offline-store.js";
import {opfsDirectory} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";

import {createZipReader} from "../../../data/distribution/packages/user-zip-reader.js";

export const readZipEntries = (...args) => createZipReader(rustCore()).readZipEntries(...args);
export const streamZipEntry = (...args) => createZipReader(rustCore()).streamZipEntry(...args);

export async function discardZipEntry(name) {
  if (!/^zip-[1-9][0-9]*$/.test(name)) throw new Error("Invalid ZIP staging file name");
  const root = await opfsDirectory(["cache", "temp", "user_import"]);
  try { await root.removeEntry(name); }
  catch (error) { if (error.name !== "NotFoundError") throw error; }
}

export async function stageZipEntry(archive, location, signal) {
  const {entry} = location;
  const root = await opfsDirectory(["cache", "temp", "user_import"], true);
  const id = await allocateLocalId("operation_id");
  const name = `zip-${id}`;
  let writer;
  let staged = false;
  try {
    const temp = await root.getFileHandle(name, {create: true});
    writer = await temp.createWritable();
    await streamZipEntry(archive, location, signal, bytes => writer.write(bytes));
    await writer.close();
    writer = null;
    signal?.throwIfAborted();
    const saved = await temp.getFile();
    if (saved.size !== entry.uncompressed) throw new Error("ZIP staged entry size changed");
    const sourceName = entry.path.split("/").at(-1);
    const file = new File([saved], sourceName);
    staged = true;
    return {name, file};
  } finally {
    if (writer) await writer.abort();
    if (!staged) await discardZipEntry(name);
  }
}

export async function withZipEntry(archive, location, signal, useFile) {
  const staged = await stageZipEntry(archive, location, signal);
  try {
    signal?.throwIfAborted();
    return await useFile(staged.file);
  } finally {
    await discardZipEntry(staged.name);
  }
}
