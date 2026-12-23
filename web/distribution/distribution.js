import {corruptData, invalidPublishedData} from "./manifest/distribution-errors.js";
import {SCENE_INDEX} from "./manifest/distribution-plan.js";
import {distributionBaseUrl} from "../shared/distribution-url.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../storage/offline-store.js";
import {boundary, fail, assetPolicy, ok} from "../shared/io.js";
import {activateInitialDistribution} from "./distribution-worker.js";
import {checkPublishedClientBuild, readRepairClientBuild} from "./build/runtime/client-build-manifests.js";
import {readDistributionManifest, readStagedDistributionMetadata} from "./manifest/distribution-metadata.js";
import {completeStagedRevision, persistDistributionFiles, reconcileActiveJournal} from "./cache/distribution-persistence.js";
import {collectDistributionFiles, restoreActiveManifestFile, verifyActiveDistribution} from "./distribution-downloads.js";
import {cacheDistributionManifest, indexedScenePaths, readActiveCacheName, writeStaticJournalStage} from "./cache/distribution-files.js";
import {createDistributionScenes} from "./distribution-scenes.js";
import {stageClientBuild} from "./build/update/client-build-candidate.js";
import {projectBuildMetadata} from "./manifest/distribution-manifest-projection.js";
import {recoverStaticRevision} from "./cache/distribution-recovery.js";
import {activeCacheKey, staticUpdateJournalKey, activeCacheName, revisionPattern, stagingPrefix, staticPrefix,
  staticManifestPath as manifestPath} from "./cache/distribution-cache-names.js";

let rejectedCandidate;

async function repairActiveDistribution(activeBuild, baseUrl, onProgress, signal) {
  const scope = new URL("./", baseUrl);
  const fixed = await readRepairClientBuild(activeBuild, scope, signal);
  const options = {repairActive:true, expectedActive:activeBuild, signal};
  signal?.throwIfAborted();
  const repaired = fixed.ok ? await stageClientBuild(fixed.value, scope, onProgress, options) : fixed;
  signal?.throwIfAborted();
  if (repaired.ok || ![404, 410].includes(repaired.httpStatus)) return repaired;
  const published = await checkPublishedClientBuild(activeBuild, signal);
  signal?.throwIfAborted();
  if (!published.ok) return published;
  if (published.value.changed)
    return {...fail("使用中のBuildの固定配布が終了しました。設定で公開中のBuildを確認してください。"),
      code:"CLIENT_BUILD_UPDATE_REQUIRED"};
  return fixed.ok ? repaired : stageClientBuild(published.value, scope, onProgress, options);
}

export {activateStagedDistribution} from "./cache/distribution-activation.js";
export {readVerifiedScene} from "./cache/distribution-files.js";
export {checkDistributionRevision} from "./manifest/distribution-metadata.js";

export async function prepareDistribution({networkOnly = false, clientBuildId = null, validateCandidate,
  onProgress = () => {}, onInitial = () => {}, signal, expectedRevision = null, activeBuild = null, fullValidation = false} = {}) {
  const result=await boundary(()=>withLocks(ASSET_STORAGE_WRITE_LOCKS,()=>prepare({networkOnly,clientBuildId,validateCandidate,onProgress,onInitial,signal,expectedRevision,activeBuild,fullValidation}),
    {wait:Boolean(activeBuild && !networkOnly && !fullValidation), signal}));
  return result.ok?result.value:result;
}
async function prepare({networkOnly,clientBuildId,validateCandidate,onProgress,onInitial,signal,expectedRevision,activeBuild,fullValidation}) {
  const stageRevision = expectedRevision !== null;
  if (stageRevision && !networkOnly) return fail("修正版の配布目録を再確認できませんでした。");
  onProgress("配布目録を確認中", 0, null);
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const baseUrl = distributionBaseUrl();
  if (clientBuildId === null && !stageRevision)
    return {...corruptData("manifest", "index.html", "missing_client_build_id"),
      code: "CLIENT_DISTRIBUTION_MANIFEST_MISSING",
      startupMessage: "起動ページのビルド情報がありません。テスト配信の最初のページから開き直してください。"};
  const manifestUrl = new URL("./" + manifestPath, baseUrl);
  const control = activeBuild ? null : await caches.open(activeCacheName);
  if (control) await recoverStaticRevision(control, baseUrl);
  const activeUrl = new URL(activeCacheKey, baseUrl);
  const activeName = control ? await readActiveCacheName(control, activeUrl) : null;
  if (activeName === null && !activeBuild) onInitial();
  if (activeName !== null && (!activeName.startsWith(staticPrefix) || !revisionPattern.test(activeName.slice(staticPrefix.length))))
    return {...corruptData("manifest", manifestPath, "invalid_active_reference"),
      logContext:{stage:"validate_active_reference", has_active:true, redownload:networkOnly, ready:"client"}};
  if (activeBuild && networkOnly) {
    const repaired = await repairActiveDistribution(activeBuild, baseUrl, onProgress, signal);
    if (!repaired.ok) return repaired;
  }
  const selectedCache = activeBuild?.cacheName ?? activeName;
  const reuseActive = selectedCache !== null && (!networkOnly || activeBuild !== null);
  const verified = await readDistributionManifest({
    activeName:selectedCache, reuseActive, manifestPath, manifestUrl, networkOnly, limit: limit.value,
    signal, stageRevision, expectedRevision, clientBuildId, activeBuild,
  });
  if (!verified.ok) return verified;
  const {bytes: manifestBytes, manifestHash, identity, manifest, planned, versioned, buildMetadata} = verified.value;
  if (!reuseActive && rejectedCandidate?.manifestUrl === manifestUrl.href &&
      rejectedCandidate.manifestHash === manifestHash && rejectedCandidate.validateCandidate === validateCandidate)
    return rejectedCandidate.failure;
  const result = await boundary(async () => {
    if (activeBuild && (activeBuild.manifestHash !== manifestHash || activeBuild.id !== identity.client_build_id))
      return corruptData("manifest", manifestPath, "client_build_id_mismatch");
    if (!activeBuild && !stageRevision && activeName !== null && activeName !== staticPrefix + manifest.version)
      return fail("異なるVersionへの更新は未対応です。現在の保存データを保持しました。");
    const cache = await caches.open(activeBuild?.cacheName ?? staticPrefix + manifest.version).catch(error => {
      if (!activeBuild || networkOnly) throw error;
      return null;
    });
    const {unavailable, scenePaths, readScene, repairScene, setIndex} = createDistributionScenes({
      cache, manifest, plannedFiles: planned.files, baseUrl, control, activeUrl, activeBuild,
    });
    const journalUrl = new URL(staticUpdateJournalKey, baseUrl);
    const journal = reuseActive || stageRevision ? null : {
      operation_id: await allocateLocalId("operation_id"),
      target_identity: {unit: "client", version: manifest.version},
      base_active_revision: activeName,
      manifest_path: manifestPath,
      manifest_sha256: manifestHash,
      files: manifest.files,
    };
    const recordStage = stage => writeStaticJournalStage(control, journalUrl, journal, stage);
    if (journal) await recordStage("staging");
    const stagingName = stagingPrefix + manifestHash;
    const stagingCache = reuseActive ? null : await caches.open(stagingName);
    const priorCache = stageRevision && activeName ? await caches.open(activeName) : null;
    const startupOnly = Boolean(activeBuild && reuseActive && !networkOnly && !fullValidation);
    const startupPaths = new Set(["runtime_config.json", SCENE_INDEX, "assets/scene/title.json"]);
    const collected = await collectDistributionFiles({
      files: manifest.files, baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision,
      signal, onProgress, scenePaths, unavailable, fixedBuild:versioned, activeBuild, plannedFiles:planned.files,
      initial:activeName === null && !activeBuild && !stageRevision,
      selectedPaths:startupOnly ? startupPaths : undefined,
    });
    if (!collected.ok) return collected;
    const staged = collected.value;
    if (buildMetadata) {
      for (const [path, bytes] of buildMetadata) staged.set(path, bytes);
    } else if (versioned) projectBuildMetadata(identity, staged);
    if (typeof validateCandidate !== "function") return fail("Candidate schema validator is required");
    let indexed;
    if (versioned || manifest.files.some(entry => entry.path.startsWith("assets/scene/"))) {
      const sceneIndex = staged.get(SCENE_INDEX);
      if (!sceneIndex) return corruptData("scene", SCENE_INDEX, "missing_scene_index");
      indexed = await boundary(() => indexedScenePaths(
        new TextDecoder("utf-8", {fatal:true}).decode(sceneIndex), manifest.files));
      if (!indexed.ok) return invalidPublishedData("scene", SCENE_INDEX, indexed.error);
    }
    const validationUnavailable = startupOnly ? new Map(unavailable) : unavailable;
    if (startupOnly) {
      for (const path of scenePaths) {
        if (!startupPaths.has(path)) validationUnavailable.set(path, null);
      }
      for (const path of indexed.value.values()) {
        if (!startupPaths.has(path)) validationUnavailable.set(path, null);
      }
    }
    const validated = await validateCandidate(staged, validationUnavailable, scenePaths);
    signal?.throwIfAborted();
    if (!validated.ok) {
      if (!reuseActive && unavailable.size === 0 && validated.kind === "invalid_published_data") {
        rejectedCandidate = {manifestUrl: manifestUrl.href, manifestHash, validateCandidate, failure: validated};
      }
      return validated;
    }
    if (stageRevision) return completeStagedRevision(stagingCache, manifestUrl, verified.value, unavailable);
    const metadata = readStagedDistributionMetadata(staged);
    setIndex(indexed?.value ?? indexedScenePaths(metadata.sceneIndex, manifest.files));
    const distribution = {...manifest, ...metadata,
      clientVersion:versioned ? identity.client_version : null, readScene, repairScene};
    if (activeBuild) {
      distribution.publicationFailures = [...unavailable.values(), ...collected.cacheFailures];
      if (verified.value.manifestCacheFailure) distribution.publicationFailures.push(verified.value.manifestCacheFailure);
      const manifestEntry = {path:manifestPath, size_bytes:manifestBytes.byteLength, sha256:manifestHash};
      const publicationEntries = [manifestEntry, ...manifest.files];
      if (!startupOnly) distribution.publication = {stored:publicationEntries.length - distribution.publicationFailures.length,
        total:publicationEntries.length};
      distribution.verifyPublication = (checkSignal, onVerificationProgress) =>
        verifyActiveDistribution(activeBuild, publicationEntries, cache, baseUrl, checkSignal,
          onVerificationProgress);
    }
    if (reuseActive) {
      if (activeBuild) {
        const restored = await restoreActiveManifestFile(activeBuild, manifestPath, manifestBytes, signal);
        return restored.ok ? ok(distribution) : restored;
      }
      const reconciled = await reconcileActiveJournal(control, journalUrl, verified.value, unavailable);
      return reconciled.ok ? ok(distribution) : reconciled;
    }
    const written = await persistDistributionFiles({
      cache, manifest, planned, staged, unavailable, operationId: journal.operation_id, onProgress,
    });
    if (!written.ok) return written;
    // The completion marker is published only after the entire immutable set is verified.
    await cacheDistributionManifest(cache, manifestUrl, manifestBytes, manifestHash);
    await recordStage("verified");
    const activated = await activateInitialDistribution(control, activeUrl, journal, signal);
    if (!activated.ok) return activated;
    await recordStage("committed");
    await caches.delete(stagingName);
    return ok(distribution);
  });
  return result.ok ? result.value : result;
}
