import {assetPolicy} from "../../../shared/io.js";

async function children(directory, signal) {
  const handles = [];
  for await (const handle of directory.values()) {
    signal?.throwIfAborted();
    handles.push(handle);
  }
  const order = assetPolicy("assetImportWalkEntries", handles.map(({name, kind}) => [name, kind]));
  if (!order.ok) throw new Error(order.error);
  return order.value.map(index => handles[index]).values();
}

export async function countImportDirectory(directory, signal, onFound = () => {}, snapshots = true) {
  const stack = [{directory, path: directory.name, entries: await children(directory, signal)}];
  const files = [];
  while (stack.length) {
    signal?.throwIfAborted();
    const parent = stack.at(-1);
    const {value: handle, done} = parent.entries.next();
    if (done) {
      stack.pop();
    } else if (handle.kind === "directory") {
      for (const ancestor of stack) {
        if (await handle.isSameEntry(ancestor.directory)) throw new Error("フォルダの循環を検出しました。");
      }
      stack.push({directory: handle, path: parent.path + "/" + handle.name, entries: await children(handle, signal)});
    } else {
      const path = parent.path + "/" + handle.name;
      if (!snapshots) {
        files.push({name:handle.name, path, useFile:async use => use(await handle.getFile())});
        await onFound(files.length);
        continue;
      }
      let snapshot;
      try {
        snapshot = await handle.getFile();
      } catch (error) {
        throw new Error(`フォルダー内のファイルを読み取れませんでした。 ${path}: ${error.message}`, {cause:error});
      }
      const {name, size, lastModified} = snapshot;
      files.push({name, size, path, async useFile(use) {
        const current = await handle.getFile();
        if (current.size !== size || current.lastModified !== lastModified)
          throw Object.assign(new Error("The folder entry changed after scanning"), {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
        return use(current);
      }, async removeFile(reader, hash, signal) {
        const current = await parent.directory.getFileHandle(handle.name);
        if (!await current.isSameEntry(handle) || await reader.hash(await current.getFile(), signal) !== hash)
          throw new Error("The external source changed after import");
        const allowed = await parent.directory.queryPermission({mode: "readwrite"});
        if (allowed !== "granted") throw new Error("External source deletion permission is unavailable");
        signal?.throwIfAborted();
        await parent.directory.removeEntry(handle.name);
      }});
      await onFound(files.length);
    }
  }
  return files;
}

export function selectedFiles(files) {
  const list = [...files];
  const paths = list.map(file => file.webkitRelativePath || file.name);
  const order = assetPolicy("assetImportRelativeOrder", paths);
  if (!order.ok) throw new Error(order.error);
  return order.value.map(index => {
    const file = list[index];
    return {name: file.name, size: file.size, path: paths[index], useFile: use => use(file)};
  });
}
