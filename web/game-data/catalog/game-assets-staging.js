import {assetPolicy, boundary, digest, opfsDirectory, writeFile} from "../../shared/io.js";
import {writeAssetBlob} from "../../storage/asset-blob.js";
import {clientDataUrl, download, sameAssetSource} from "./asset-source.js";
import {checkedBytes, commonFile, isRequiredEntryFailure, MANIFEST, parseGameAssetsManifest, readStagedEntry, readVerifiedEntry, stagePath} from "./game-assets-files.js";
import {invalidPublishedData} from "../../distribution/manifest/distribution-errors.js";
import {inspectManagedRevision, sameInventory} from "../managed/managed-asset-publication.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";
import {allocateLocalId} from "../../storage/offline-store.js";
import {validateCatalog} from "./game-assets-catalog-validation.js";

async function collectStagedEntries(wasm, entries, stage, {previousStage, redownload, checkLocalScene, onProgress, signal}) {
  const files = {};
  const failures = [];
  let sharedFailure = false;
  const total = entries.length;
  let bytesTotal = entries.reduce((sum, entry) => sum + entry.size_bytes, 0);
  let receivedBytes = 0;
  let completed = 0;
  onProgress("ゲームデータを取得・検証中", completed, total);
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (!redownload) {
      const saved = await readStagedEntry(wasm, stage, entry, files, checkLocalScene);
      if (saved.ok) {
        bytesTotal -= entry.size_bytes;
        onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
        continue;
      }
      if (saved.kind === "invalid_published_data") {
        failures.push(saved);
        sharedFailure = true;
        bytesTotal -= entry.size_bytes;
        continue;
      }
    }
    const reusable = await reuseCommonEntry(wasm, stage, entry, files, checkLocalScene)
      ?? (previousStage && await reusePublishedEntry(wasm, previousStage, stage, entry, files, checkLocalScene));
    if (reusable?.ok) {
      bytesTotal -= entry.size_bytes;
      onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
      continue;
    }
    let currentBytes = 0;
    const prepared = await boundary(() => stageFile(wasm, entry, stage, files, signal, count => {
      currentBytes = count;
      onProgress("ゲームデータを取得・検証中", completed, total,
        {received: receivedBytes + currentBytes, total: bytesTotal});
    }, checkLocalScene));
    receivedBytes += currentBytes;
    signal?.throwIfAborted();
    const outcome = prepared.ok ? prepared.value : prepared;
    if (!outcome.ok) {
      failures.push(Object.assign(outcome, {path:entry.path}));
      if (isRequiredEntryFailure(entry, outcome)) sharedFailure = true;
    } else {
      onProgress("ゲームデータを取得・検証中", ++completed, total);
    }
  }
  return {files, failures, sharedFailure};
}

async function reusePublishedEntry(wasm, previousStage, stage, entry, files, checkLocalScene) {
  let file;
  const verified = await readVerifiedEntry(wasm, entry, files, async () => {
    file = await (await previousStage.getFileHandle(entry.sha256)).getFile();
    return file;
  }, checkLocalScene);
  if (!verified.ok) return null;
  await writeAssetBlob(stage, entry.sha256, file, undefined, entry.sha256);
  return verified;
}
async function reuseCommonEntry(wasm, stage, entry, files, checkLocalScene) {
  let bytes;
  try {
    bytes = await commonFile(entry);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  if (!bytes || !(await checkedBytes(entry, bytes)).ok) return null;
  await writeFile(stage, entry.sha256, bytes);
  return readStagedEntry(wasm, stage, entry, files, checkLocalScene);
}
async function stageFile(wasm, entry, stage, files, signal, onBytes, checkLocalScene) {
  const received = await download(clientDataUrl(entry.path), entry.size_bytes, {signal, onBytes});
  if (!received.ok) return received;
  const checked = await checkedBytes(entry, received.value);
  if (!checked.ok) return checked;
  await writeFile(stage, entry.sha256, checked.value);
  return readStagedEntry(wasm, stage, entry, files, checkLocalScene);
}

export async function stageCatalogCandidate(context, {source, manifest, sharedAssets, redownload = false, onProgress, signal, stageOnly = false}) {
  const parsed = parseGameAssetsManifest(context.wasm, manifest);
  if (!parsed.ok) return parsed;
  const {text, files: entries} = parsed.value;
  if (sharedAssets !== undefined) {
    const verified = assetPolicy("sharedDistributionAssets", sharedAssets, entries);
    if (!verified.ok) return invalidPublishedData("game_assets", MANIFEST, verified.error);
  }
  const checkLocalScene = sharedAssets === undefined;
  const revision = await digest(manifest);
  const rejected = context.readRejectedRevision();
  if (rejected?.revision === revision && rejected.build === context.build
      && sameAssetSource(rejected.source, source))
    return {...rejected.failure, previousActive: context.readPublished() !== null};
  await requireSettledAssetOperations();
  const stage = await opfsDirectory(stagePath(source, revision), true);
  const previousStage = stageOnly ? await context.readPublishedStage() : null;
  const journal = {
    operation_id: await allocateLocalId("operation_id"),
    target_identity: {unit: "game_assets_candidate", source},
    manifest_sha256: revision,
    files: entries,
  };
  const recordStage = status => writeFile(stage, "update-journal.json",
    JSON.stringify({...journal, stage: status}));
  await recordStage("staging");
  const {files, failures, sharedFailure} = await collectStagedEntries(context.wasm, entries, stage, {
    previousStage, redownload, checkLocalScene, onProgress, signal,
  });
  // Keep verified files available for staging recovery while the collection is incomplete.
  const previous = context.readPublished();
  const unavailable = failures.map(failure => failure.path);
  // A missing installed copy can be repaired even if the list of files
  // already unavailable in this revision stays the same.
  const preservesRevision = sameInventory(previous, {revision, source}) && previous.build === context.build;
  if (failures.length) {
    const decision = assetPolicy("catalogStagingFailure",
      failures.map(failure => [failure.path, failure.kind]),
      previous === null ? null : previous.unavailable ?? [],
      preservesRevision, stageOnly || sharedFailure);
    if (!decision.ok) throw new Error(decision.error);
    if (decision.value) {
      const {failureIndex, rejectRevision} = decision.value;
      const failure = {...failures[failureIndex], failures, previousActive:previous !== null};
      if (rejectRevision)
        context.rejectRevision({revision, build:context.build, source, failure});
      return failure;
    }
  }
  const candidate = new context.wasm.GameAssetsCore();
  try {
    const result = validateCatalog(candidate, text, files, failures);
    if (result.kind === "corrupt") {
      return context.catalogFailure(result, {revision, build: context.build, source}, failures);
    }
    if (stageOnly) {
      if (!result.ok) return result;
      const ready = JSON.parse(candidate.revision_feature_status());
      if (!ready.ok) return ready;
      const control = await opfsDirectory(["cache", "game_assets"], true);
      const inspected = await inspectManagedRevision(control, entries);
      if (!inspected.ok) return inspected;
    }
    await writeFile(stage, MANIFEST, manifest);
    if (!failures.length) await recordStage("verified");
    if (stageOnly) return {...result, staged:true, stagedRevision:{source,revision}};
    const marker = {revision, source, build: context.build, unavailable};
    return await context.publishCandidate(candidate, result, stage, marker, entries, signal);
  } finally {
    if (!context.isActiveCatalog(candidate)) candidate.free();
  }
}
