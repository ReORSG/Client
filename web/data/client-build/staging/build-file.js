import {boundary, fetchBytes, ok, readOpfsFileIfPresent} from "../../../shared/io.js";
import {assetMatches} from "../../storage/asset-blob.js";
import {corruptData} from "../../distribution/distribution-errors.js";
import {cacheStaticFile, storeStaticFile, verifiedBytes, verifyCachedStaticFile} from "../../distribution/distribution-files.js";
import {buildStorageParts} from "../client-build-storage.js";

export async function prepareFile(cache, candidate, entry, scope, contentType, {readSource, reuseStored, localOnly = false, priorId, signal, onBytes}) {
  signal?.throwIfAborted();
  const url = new URL(entry.path, scope);
  const parts = buildStorageParts(candidate.id, entry.path);
  const stored = reuseStored && await boundary(async () => {
    const file = await readOpfsFileIfPresent(parts);
    return file && await assetMatches(file, entry.size_bytes, entry.sha256, signal) ? ok(file) : null;
  });
  signal?.throwIfAborted();
  if (stored?.kind === "storage_full") throw stored.exception;
  const verifiedStored = stored?.ok ? stored.value : null;
  const cached = await boundary(() => verifyCachedStaticFile(cache, url, entry, "static",
    {signal, verifyOnly:Boolean(verifiedStored?.ok)}));
  signal?.throwIfAborted();
  if (cached.kind === "storage_full") throw cached.exception;
  let collected = cached.ok ? cached.value : cached;
  if (!collected.ok) {
    if (verifiedStored?.ok) collected = verifiedStored;
    else {
      if (!entry.package && (!readSource || localOnly) && priorId && priorId !== candidate.id) {
        const reusable = await boundary(async () => {
          const old = await readOpfsFileIfPresent(buildStorageParts(priorId, entry.path));
          return old && await assetMatches(old, entry.size_bytes, entry.sha256, signal) ? ok(old) : null;
        });
        signal?.throwIfAborted();
        if (reusable.kind === "storage_full") throw reusable.exception;
        if (reusable.ok && reusable.value?.ok) collected = reusable.value;
      }
    }
    if (!collected.ok) {
      const publishedPath = candidate.generation ? `builds/${candidate.id}/${entry.path}` : entry.path;
      if (entry.package) return collected;
      const downloaded = readSource ? await readSource(entry)
        : await fetchBytes(publishedPath, {updateRevision:candidate.manifestHash, limit:entry.size_bytes, signal, onBytes});
      signal?.throwIfAborted();
      if (downloaded.diagnostic === "size_mismatch")
        return {...corruptData("static", entry.path, downloaded.diagnostic),
          logContext:{stage:"read_file", source:"network", expected_size:entry.size_bytes, actual_size:downloaded.actualSize,
            expected_sha256:entry.sha256, http_status:downloaded.httpStatus}};
      if (!downloaded.ok) return {...downloaded, exception:downloaded.exception, path:entry.path,
        logContext:{stage:"read_file", expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
      collected = await verifiedBytes(downloaded.value, entry, "static");
      if (!collected.ok) return {...collected, logContext:{...collected.logContext, stage:"verify_downloaded_file",
        http_status:downloaded.httpStatus}};
    }
    signal?.throwIfAborted();
    const source = collected.value;
    const verifyOnly = source instanceof Blob;
    await cacheStaticFile(cache, url, source, contentType);
    collected = await verifyCachedStaticFile(cache, url, entry, "static", {signal, verifyOnly});
    if (!collected.ok) return {...collected, logContext:{...collected.logContext, stage:"verify_cached_file",
      expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
    if (verifyOnly) collected = ok(source);
  }
  if (verifiedStored?.ok) return verifiedStored;
  signal?.throwIfAborted();
  return storeStaticFile(parts, collected.value, entry, "static", signal, {returnFile:true});
}
