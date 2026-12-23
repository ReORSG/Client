import {CHARACTER_FALLBACK} from "../../game-data/catalog/asset-source.js";
import {distributionBaseUrl} from "../../shared/distribution-url.js";
import {boundary, ok, readOpfsFile} from "../../shared/io.js";
import {corruptData} from "../manifest/distribution-errors.js";
import {cacheDistributionManifest, cacheStaticFile, storeStaticFile, verifiedBytes, verifyCachedStaticFile,
  writeStaticJournalStage} from "./distribution-files.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "../../storage/asset-writer-state.js";

const separatelyVerifiedFallbackPath = CHARACTER_FALLBACK.slice(2);

function writesToOpfs(path, unavailable) {
  // The GameAssets loader verifies and stores the shared fallback separately.
  return !unavailable.has(path) && path !== separatelyVerifiedFallbackPath;
}

export async function reconcileActiveJournal(control, journalUrl, {manifest, manifestHash, planned}, unavailable) {
  const record = await control.match(journalUrl);
  const pending = record ? await record.json().catch(() => null) : null;
  if (pending?.stage === "verified" &&
      Number.isSafeInteger(pending.operation_id) && pending.operation_id > 0 &&
      pending.target_identity?.unit === "client" &&
      pending.target_identity.version === manifest.version &&
      pending.manifest_sha256 === manifestHash) {
    const verified = await verifyPublishedFiles(manifest, planned, unavailable);
    if (!verified.ok) return verified;
    await writeStaticJournalStage(control, journalUrl, pending, "committed");
  }
  return ok(null);
}

export async function completeStagedRevision(cache, url, {bytes, manifestHash, identity, files}, unavailable) {
  if (unavailable.size) return unavailable.values().next().value;
  await cacheDistributionManifest(cache, url, bytes, manifestHash);
  const sharedAssets = files.filter(entry => entry.path === CHARACTER_FALLBACK ||
    (entry.path.startsWith("./assets/scene/") && entry.path.endsWith(".json") &&
     entry.path !== "./assets/scene/scene_index.json"));
  return ok({version:manifestHash, clientBuildId:identity.client_build_id, sharedAssets});
}

async function verifyPublishedFiles(manifest, planned, unavailable) {
  await verifyAssetWriterStopped();
  for (const [index, entry] of manifest.files.entries()) {
    if (!writesToOpfs(entry.path, unavailable)) continue;
    const parts = planned.files[index].parts;
    const readback = await boundary(async () => verifiedBytes(await readOpfsFile(parts), entry, "static"));
    if (!readback.ok) return corruptData("static", entry.path, readback.error);
    if (!readback.value.ok) return readback.value;
  }
  return ok(null);
}

export async function persistDistributionFiles({cache, manifest, planned, staged, unavailable, operationId, onProgress}) {
  // No existing file is touched until every candidate byte sequence has been verified.
  // Once publication starts, finish its existing readback and activation boundary.
  const destinations = manifest.files.flatMap((entry, index) =>
    writesToOpfs(entry.path, unavailable) ? ["./" + planned.files[index].parts.join("/")] : []);
  onProgress("配布ファイルを保存中", 0, manifest.files.length);
  return trackDestinationWrites(operationId, destinations, async () => {
    for (const [index, entry] of manifest.files.entries()) {
      if (unavailable.has(entry.path)) continue;
      let bytes = staged.get(entry.path);
      if (writesToOpfs(entry.path, unavailable)) {
        const parts = planned.files[index].parts;
        const saved = await storeStaticFile(parts, bytes, entry, "static");
        if (!saved.ok) return saved;
        bytes = saved.value;
      }
      const url = new URL("./" + entry.path, distributionBaseUrl());
      const type = planned.files[index].content_type;
      await cacheStaticFile(cache, url, bytes, type);
      const verified = await verifyCachedStaticFile(cache, url, entry, "static");
      if (!verified.ok) return verified;
      onProgress("配布ファイルを保存中", index + 1, manifest.files.length);
    }
    return ok(null);
  });
}
