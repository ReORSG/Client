import {boundary, fail, fetchBytes, ok} from "../../shared/io.js";
import {trackDestinationWrites} from "../storage/asset-writer-state.js";
import {corruptData, invalidPublishedData} from "./distribution-errors.js";
import {cacheStaticFile, readActiveCacheName, readVerifiedScene, sceneDistributionPath, storeStaticFile,
  verifiedBytes} from "./distribution-files.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../storage/offline-store.js";
import {staticPrefix} from "./distribution-cache-names.js";
import {buildStorageParts, isActiveBuildWritable} from "../client-build/client-build-storage.js";
import {distributionSceneInventory} from "./distribution-plan.js";
import {readFixedBuildEntry} from "../client-build/staging/build-packages.js";

export function createDistributionScenes({cache, manifest, plannedFiles, baseUrl, control, activeUrl, activeBuild = null}) {
  const unavailable = new Map();
  const {files} = manifest;
  const {scenes, repairable} = distributionSceneInventory(files, Boolean(activeBuild));
  const sceneFiles = new Map(scenes.map(index => [files[index].path, files[index]]));
  const repairableScenes = new Map(repairable.map(index => [files[index].path, index]));
  const scenePaths = new Set(repairableScenes.keys());
  const readScene = (name, signal) => unavailable.get(sceneDistributionPath(name))
    ?? readVerifiedScene(cache, sceneFiles, baseUrl, name, signal);
  async function currentDistribution() {
    if (!activeBuild) return await readActiveCacheName(control, activeUrl) === staticPrefix + manifest.version;
    return activeBuild.manifestHash === manifest.version && await isActiveBuildWritable(activeBuild);
  }
  async function repairScene(name, validateScene) {
    const path = sceneDistributionPath(name);
    const index = repairableScenes.get(path);
    if (index === undefined) return {...fail("このSceneは個別に再取得できません。"), path};
    const previousFailure = unavailable.get(path);
    if (previousFailure?.kind === "invalid_published_data") return previousFailure;
    const entry = manifest.files[index];
    const result = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      if (!await currentDistribution())
        return fail("使用中の配布集合が変更されました。");
      const bytes = activeBuild ? await readFixedBuildEntry(activeBuild, entry)
        : await fetchBytes(path, {networkOnly:true, limit:entry.size_bytes});
      if (bytes.diagnostic === "size_mismatch")
        return {...corruptData("scene", path, "size_mismatch"), logContext:{
          stage:"fetch_scene", expected_size:entry.size_bytes, actual_size:bytes.actualSize,
          http_status:bytes.httpStatus,
        }};
      if (!bytes.ok) return bytes;
      const verified = await verifiedBytes(bytes.value, entry, "scene");
      if (!verified.ok) return verified;
      const validated = validateScene(bytes.value, name);
      if (!validated.ok) {
        const failure = invalidPublishedData("scene", path, validated.error);
        unavailable.set(path, failure);
        return failure;
      }
      const parts = activeBuild ? buildStorageParts(activeBuild.id, path) : plannedFiles[index].parts;
      if (!await currentDistribution()) return fail("使用中の配布集合が変更されました。");
      const operationId = await allocateLocalId("operation_id");
      const saved = await trackDestinationWrites(operationId, ["./" + parts.join("/")], () =>
        storeStaticFile(parts, bytes.value, entry, "scene"));
      if (!saved.ok) return saved;
      await cacheStaticFile(cache, new URL("./" + path, baseUrl), saved.value, "application/json");
      const ready = await readVerifiedScene(cache, sceneFiles, baseUrl, name);
      if (!ready.ok) return ready;
      unavailable.delete(path);
      return ok(null);
    }));
    const outcome = result.ok ? result.value : result;
    if (!outcome.ok && outcome.path === undefined) outcome.path = path;
    return outcome;
  }
  return {unavailable, scenePaths, readScene, repairScene};
}
