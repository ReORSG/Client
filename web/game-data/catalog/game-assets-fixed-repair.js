import {allocateLocalId} from "../../storage/offline-store.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {buildStorageParts, isActiveBuildWritable} from "../../distribution/build/runtime/client-build-storage.js";
import {cacheStaticFile, storeStaticFile, verifiedBytes, verifyCachedStaticFile} from "../../distribution/cache/distribution-files.js";
import {catalogFeatureKinds, decodeFile, isCatalogFeatureKind} from "./game-assets-files.js";
import {validateCatalog} from "./game-assets-catalog-validation.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {readFixedBuildEntry} from "../../distribution/build/staging/build-packages.js";
import {distributionBaseUrl} from "../../shared/distribution-url.js";
import {corruptData, invalidPublishedData} from "../../distribution/manifest/distribution-errors.js";

function validateFeature(wasm, manifest, files, entry) {
  const catalog = new wasm.GameAssetsCore();
  try {
    const candidate = validateCatalog(catalog, manifest, files);
    if (candidate.kind === "corrupt")
      return invalidPublishedData("game_assets", candidate.path ?? entry.path, candidate.diagnostic);
    const checked = JSON.parse(catalog.fixed_feature_diagnostic(entry.path));
    if (!checked.ok) return invalidPublishedData("game_assets", entry.path, checked.error);
    return checked.value === null ? ok(null) : invalidPublishedData("game_assets", entry.path, checked.value);
  } finally { catalog.free(); }
}

// Caller holds the game data and asset storage writer locks.
export async function repairFixedFeatureFiles(wasm, build, {
  manifest, entries, failures, files, onProgress, signal, repairKinds = catalogFeatureKinds(),
}) {
  const allowed = new Set(repairKinds);
  await requireSettledAssetOperations();
  if (!await isActiveBuildWritable(build)) throw new Error("使用中のBuildが変更されました。");
  const indexed = new Map(entries.filter(entry => isCatalogFeatureKind(entry.kind) && allowed.has(entry.kind))
    .map(entry => [entry.path, entry]));
  const remaining = [];
  const cache = await caches.open(build.cacheName);
  const baseUrl = distributionBaseUrl();
  const task = "不足しているゲームデータを再取得中";
  const repairable = failure => indexed.has(failure.path) && ["missing", "corrupt"].includes(failure.kind);
  const total = failures.filter(repairable).length;
  let completed = 0;
  onProgress(task, 0, total);
  for (const failure of failures) {
    signal?.throwIfAborted();
    if (!repairable(failure)) {
      remaining.push(failure);
      continue;
    }
    const entry = indexed.get(failure.path);
    const repaired = await boundary(async () => {
      if (!await isActiveBuildWritable(build)) return fail("使用中のBuildが変更されました。");
      const path = entry.path.slice(2);
      const url = new URL(path, baseUrl);
      const cached = await verifyCachedStaticFile(cache, url, entry, "game_assets", {signal});
      let verified = cached;
      if (!cached.ok) {
        const received = await readFixedBuildEntry(build, entry, signal, baseUrl);
        if (received.diagnostic === "size_mismatch")
          return {...corruptData("game_assets", entry.path, received.diagnostic), logContext:{
            stage:"read_file", expected_size:entry.size_bytes, actual_size:received.actualSize,
            expected_sha256:entry.sha256, http_status:received.httpStatus,
          }};
        if (!received.ok) return received;
        verified = await verifiedBytes(received.value, entry, "game_assets");
      }
      if (!verified.ok) return verified;
      const decodedFiles = {};
      const decoded = await decodeFile(wasm, entry, verified.value, decodedFiles, false);
      if (!decoded.ok) return decoded;
      const semantic = validateFeature(wasm, manifest, {...files, ...decodedFiles}, entry);
      if (!semantic.ok) return semantic;
      signal?.throwIfAborted();
      if (!await isActiveBuildWritable(build)) return fail("使用中のBuildが変更されました。");
      const parts = buildStorageParts(build.id, path);
      const operationId = await allocateLocalId("operation_id");
      const saved = await trackDestinationWrites(operationId, ["./" + parts.join("/")], () =>
        storeStaticFile(parts, verified.value, entry, "game_assets", signal));
      signal?.throwIfAborted();
      if (!saved.ok) return saved;
      if (!cached.ok) {
        await cacheStaticFile(cache, url, saved.value, "application/json");
        const readback = await verifyCachedStaticFile(cache, url, entry, "game_assets", {signal});
        if (!readback.ok) return readback;
      }
      signal?.throwIfAborted();
      Object.assign(files, decodedFiles);
      return ok(null);
    });
    signal?.throwIfAborted();
    const outcome = repaired.ok ? repaired.value : repaired;
    if (!outcome.ok) remaining.push({...outcome, path:entry.path});
    onProgress(task, ++completed, total);
  }
  signal?.throwIfAborted();
  return remaining;
}
