import {boundary, digest, fail, opfsDirectory} from "../../shared/io.js";
import {questBlocksDataSwitch} from "../../quest/storage/quest-storage.js";
import {publishVerifiedAssets, replaceVerifiedAssets, sameInventory} from "../managed-assets/managed-asset-publication.js";
import {managedAssetMarker} from "../managed-assets/managed-asset-paths.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {QUEST_RUN_LOCK, withLocks} from "../storage/offline-store.js";
import {stagePath} from "./game-assets-files.js";

export function deferredGameAssetsSwitch() {
  return {...fail("進行中のQuestまたは未確認の報酬があるため、ゲームデータの切り替えを保留しました。"),
    kind: "deferred"};
}

export async function activateStagedRevision(context, onProgress, signal) {
  if (!context.source || !context.manifest) return null;
  const revision = await digest(context.manifest);
  const source = context.source;
  let previous = context.readPublished();
  if (!previous) {
    try {
      previous = await managedAssetMarker(await opfsDirectory(["cache", "game_assets"]), "candidate.json");
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  if (!previous) return null;
  if (previous.revision === revision && previous.source.commit_sha === source.commit_sha &&
      previous.source.release_tag === source.release_tag) return null;
  const stage = await boundary(() => opfsDirectory(stagePath(source, revision)));
  if (!stage.ok || (await managedAssetMarker(stage.value, "update-journal.json"))?.stage !== "verified")
    return null;
  const marker = {source, revision, build:context.build, unavailable:[]};
  const candidate = new context.wasm.GameAssetsCore();
  try {
    const validated = await context.readStage(marker, onProgress, candidate, signal);
    if (!validated.ok) return validated;
    if (validated.failures?.length) return {...validated.failures[0], failures:validated.failures};
    const ready = JSON.parse(candidate.revision_feature_status());
    if (!ready.ok) return ready;
    return await withLocks([QUEST_RUN_LOCK], async () => {
      signal?.throwIfAborted();
      if (await questBlocksDataSwitch()) return deferredGameAssetsSwitch();
      await requireSettledAssetOperations();
      const control = await opfsDirectory(["cache", "game_assets"]);
      const result = await replaceVerifiedAssets(control, marker);
      if (!result.ok) return result;
      context.adoptCandidate(candidate, {...marker, materialized:true});
      return validated;
    });
  } finally {
    if (!context.isActiveCatalog(candidate)) candidate.free();
  }
}

export function publishCatalogCandidate(adoptCandidate, candidate, result, stage, marker, entries, signal) {
  return withLocks([QUEST_RUN_LOCK], async () => {
    signal?.throwIfAborted();
    const control = await opfsDirectory(["cache", "game_assets"], true);
    const active = await managedAssetMarker(control, "candidate.json");
    // Restoring the same bytes does not change the checkpoint's input fingerprints.
    const sameRevision = sameInventory(active, marker) && active.build === marker.build;
    if (!sameRevision && await questBlocksDataSwitch()) return deferredGameAssetsSwitch();
    await requireSettledAssetOperations();
    const published = await publishVerifiedAssets(control, stage, marker, entries);
    if (!published.ok) return published;
    const total = entries.length;
    // Stored entries = manifest entries − unavailable entries.
    result.publication = {stored: total - marker.unavailable.length, total};
    candidate.set_status(JSON.stringify(result));
    adoptCandidate(candidate, marker);
    return result;
  });
}
