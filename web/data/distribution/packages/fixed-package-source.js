import {boundary, localPath, ok, opfsDirectory} from "../../../shared/io.js";
import {useVerifiedPackage} from "./package-transfer.js";

export async function readPackageEntry(directory, entry) {
  const parts = entry.path.replace(/^\.\//, "").split("/");
  const name = parts.pop();
  for (const part of parts) directory = await directory.getDirectoryHandle(part);
  return (await directory.getFileHandle(name)).getFile();
}

export async function withFixedPackage({scope, prefix, descriptor, files, revision, dictionary,
  signal, onBytes, onProgress}, useFiles) {
  const path = prefix + descriptor.path;
  if (!localPath(path) || !descriptor.path.startsWith("packages/")) throw new Error("Invalid ZIP distribution path");
  const url = new URL(path, scope);
  if (url.origin !== location.origin || !url.href.startsWith(scope)) throw new Error("Invalid ZIP distribution scope");
  return navigator.locks.request("reorsg-distribution-package-stage", {mode:"exclusive", signal}, async () => {
    const scratch = await opfsDirectory(["cache", "temp", "distribution_packages"], true);
    const installer = /\/__bootstrap_install\/([a-f0-9]{64})\//.exec(new URL(import.meta.url).pathname);
    const workerUrl = installer && new URL(`__package_worker/${installer[1]}/package-worker.js`, scope);
    const headers = dictionary ? {"X-ReORSG-Dictionary-Release":"1"} : {"X-ReORSG-Update-Revision":revision};
    const request = () => fetch(url, {cache:"no-store", mode:"same-origin", redirect:"error", headers, signal});
    const result = await boundary(() => useVerifiedPackage({
      descriptor, files, scratch, workerUrl:workerUrl || undefined, signal, onBytes, onProgress,
      async response() {
        const first = await boundary(request);
        signal?.throwIfAborted();
        if (first.ok && first.value.ok) return first.value;
        if (first.ok) await first.value.body?.cancel();
        return request();
      },
    }, useFiles));
    if (result.ok) return ok(result.value);
    const error = result.exception;
    return {...result, exception:error, path, httpStatus:error?.httpStatus,
      kind:result.kind ?? ([404, 410].includes(error?.httpStatus) ? "missing" : "corrupt"),
      diagnostic:error?.stage ?? "package_transfer_failed",
      logContext:{stage:error?.stage ?? "fetch_package", path, candidate_path:error?.path,
        expected_sha256:descriptor.sha256, expected_size:descriptor.size_bytes, actual_size:error?.actualSize,
        http_status:error?.httpStatus}};
  });
}

export function matchingPackage(manifest, descriptor, entries) {
  const previous = manifest?.packages?.find(item => item.sha256 === descriptor.sha256 &&
    item.size_bytes === descriptor.size_bytes && item.uncompressed_size_bytes === descriptor.uncompressed_size_bytes);
  if (!previous) return false;
  const members = manifest.files.filter(item => item.package === previous.path);
  return members.length === entries.length && members.every((item, index) => {
    const expected = entries[index];
    return item.path === expected.path && item.sha256 === expected.sha256 && item.size_bytes === expected.size_bytes;
  });
}
