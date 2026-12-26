import {boundary, fetchBytes, ok, readOpfsFileIfPresent} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {corruptData, missingData} from "./manifest/distribution-errors.js";
import {isCatalogFeatureKind} from "../game-data/catalog/game-assets-files.js";
import {CHARACTER_FALLBACK} from "../game-data/catalog/asset-source.js";
import {buildStorageParts} from "./build/runtime/client-build-storage.js";
import {cacheStaticFile, storeStaticFile, verifiedBytes, verifyCachedStaticFile} from "./cache/distribution-files.js";
import {distributionDownloadPlan} from "./manifest/distribution-plan.js";

export async function restoreActiveManifestFile(build, path, bytes, signal) {
  const parts = buildStorageParts(build.id, path);
  const entry = {path, size_bytes:bytes.byteLength, sha256:build.manifestHash};
  const stored = await boundary(async () => {
    const file = await readOpfsFileIfPresent(parts);
    return file ? verifiedBytes(file, entry, "manifest") : null;
  });
  signal?.throwIfAborted();
  if (stored.kind === "storage_full") throw stored.exception;
  if (stored.ok && stored.value?.ok) return ok(null);
  return storeStaticFile(parts, bytes, entry, "manifest", signal);
}

export async function verifyActiveDistribution(build, entries, cache, baseUrl, signal, onProgress) {
  signal?.throwIfAborted();
  if (!cache) return missingData("static", entries[0].path, "missing_cached_file");
  const task = "保存済みの配布ファイルを再検証中";
  onProgress?.(task, 0, entries.length);
  let verified = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    const opfsRead = await boundary(() => readVerifiedFixedDistributionFile(build, entry, "static"));
    signal?.throwIfAborted();
    const stored = opfsRead.ok ? opfsRead.value
      : {...opfsRead, exception:opfsRead.exception, path:entry.path, diagnostic:"saved_file_unreadable"};
    if (!stored.ok) return stored;
    const cacheRead = await boundary(() =>
      verifyCachedStaticFile(cache, new URL("./" + entry.path, baseUrl), entry, "static", {signal}));
    signal?.throwIfAborted();
    const cached = cacheRead.ok ? cacheRead.value
      : {...cacheRead, exception:cacheRead.exception, path:entry.path, diagnostic:"cached_file_unreadable"};
    if (!cached.ok) return cached;
    onProgress?.(task, ++verified, entries.length);
  }
  signal?.throwIfAborted();
  return ok(null);
}

export async function collectDistributionFiles({
  files, baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision,
  signal, onProgress, scenePaths, unavailable, fixedBuild = false, activeBuild = null, plannedFiles = [], initial = false, selectedPaths,
}) {
  const staged = new Map();
  const cacheFailures = [];
  const task = reuseActive ? "保存済み配布ファイルを検証中" : "配布ファイルを取得・検証中";
  const {totalBytes, order} = distributionDownloadPlan(files, initial);
  const indexes = selectedPaths ? [...order].filter(index => selectedPaths.has(files[index].path)) : order;
  const fileTotal = selectedPaths ? indexes.length : files.length;
  const bytesTotal = selectedPaths ? indexes.reduce((sum, index) => sum + files[index].size_bytes, 0) : totalBytes;
  let receivedBytes = 0;
  onProgress(task, 0, fileTotal);
  for (const index of indexes) {
    const entry = files[index];
    signal?.throwIfAborted();
    let currentBytes = 0;
    const acquired = await acquireDistributionFile(entry, {
      baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision, signal,
      activeBuild, contentType:plannedFiles[index]?.content_type,
      onBytes(count) {
        currentBytes = count;
        onProgress(task, staged.size, fileTotal,
          {received: receivedBytes + currentBytes, total: bytesTotal});
      },
    });
    signal?.throwIfAborted();
    receivedBytes += currentBytes;
    if (!acquired.ok) {
      const feature = fixedBuild && isCatalogFeatureKind(entry.kind);
      const fallback = activeBuild && !networkOnly && entry.kind === "fallback_asset" &&
        entry.path === CHARACTER_FALLBACK.slice(2);
      if (stageRevision || (!scenePaths.has(entry.path) && !feature && !fallback && entry.required_for !== "optional"))
        return acquired;
      if (acquired.kind !== "missing" || entry.required_for !== "optional") {
        reportError("OPTIONAL_DISTRIBUTION_FILE_FAILED", {
          component:"static_distribution", operation:"acquire_file",
          detail:{...acquired.logContext, path:entry.path, diagnostic:acquired.diagnostic},
          exception:acquired.exception, occurrence:acquired.exception ?? acquired,
        });
      }
      unavailable.set(entry.path, acquired);
      continue;
    }
    if (acquired.cacheFailure) {
      const failure = acquired.cacheFailure;
      cacheFailures.push({...failure, exception:failure.exception, path:entry.path});
    }
    staged.set(entry.path, acquired.value);
    onProgress(task, staged.size, fileTotal);
  }
  return {...ok(staged), cacheFailures};
}

async function acquireDistributionFile(entry, {
  baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision, signal, onBytes,
  activeBuild, contentType,
}) {
  const url = new URL("./" + entry.path, baseUrl);
  if (reuseActive) {
    if (activeBuild) return reconcileActiveFile(activeBuild, entry, cache, url, contentType, networkOnly, signal);
    return verifyCachedStaticFile(cache, url, entry, "static", {signal});
  }
  if (!networkOnly || stageRevision) {
    const verified = await verifyCachedStaticFile(stagingCache, url, entry, "static", {signal});
    if (verified.ok) return verified;
  }
  const previous = priorCache && await verifyCachedStaticFile(priorCache, url, entry, "static", {signal});
  const acquired = previous?.ok ? previous : await fetchVerifiedDistributionFile(entry, {networkOnly, signal, onBytes});
  signal?.throwIfAborted();
  if (acquired.ok) await stagingCache.put(url, new Response(acquired.value));
  return acquired;
}

export async function readVerifiedFixedDistributionFile(build, entry, kind) {
  const file = await readOpfsFileIfPresent(buildStorageParts(build.id, entry.path));
  return file ? verifiedBytes(file, entry, kind) : missingData(kind, entry.path, "missing_saved_file");
}

async function reconcileActiveFile(build, entry, cache, url, contentType, requireCache, signal) {
  const parts = buildStorageParts(build.id, entry.path);
  const [read, checked] = await Promise.all([
    boundary(() => readVerifiedFixedDistributionFile(build, entry, "static")),
    cache ? boundary(() => verifyCachedStaticFile(cache, url, entry, "static", {signal})) : null,
  ]);
  signal?.throwIfAborted();
  const stored = read.ok ? read.value : read;
  if (!cache) {
    if (!stored.ok) return stored;
    const cacheFailure = missingData("static", entry.path, "missing_cached_file");
    return requireCache ? cacheFailure : {...stored, cacheFailure};
  }
  const cached = checked.ok ? checked.value : checked;
  if (cached.ok) return stored.ok ? cached : storeStaticFile(parts, cached.value, entry, "static", signal);
  if (!stored.ok) return cached.kind === "missing" && stored.kind !== "missing" ? stored : cached;
  const restored = await boundary(async () => {
    await cacheStaticFile(cache, url, stored.value, contentType);
    return verifyCachedStaticFile(cache, url, entry, "static", {signal});
  });
  const cachedAgain = restored.ok ? restored.value : restored;
  if (requireCache) return cachedAgain;
  return cachedAgain.ok ? stored : {...stored, cacheFailure:cachedAgain};
}

async function fetchVerifiedDistributionFile(entry, {networkOnly, signal, onBytes}) {
  const bytes = await fetchBytes(entry.path, {networkOnly, limit: entry.size_bytes, signal, onBytes});
  signal?.throwIfAborted();
  const logContext = {source:"network", redownload:networkOnly, http_status:bytes.httpStatus,
    expected_size:entry.size_bytes, expected_sha256:entry.sha256};
  if (bytes.diagnostic === "size_mismatch") return {...corruptData("static", entry.path, bytes.diagnostic),
    logContext:{...logContext, stage:"read_file", actual_size:bytes.actualSize}};
  if (!bytes.ok) return {...bytes, exception:bytes.exception, logContext:{...logContext, stage:"fetch_file"}};
  const verified = await verifiedBytes(bytes.value, entry, "static");
  if (!verified.ok)
    return {...corruptData("static", entry.path, "size_or_hash_mismatch"),
      logContext:{...logContext, ...verified.logContext}};
  return bytes;
}
