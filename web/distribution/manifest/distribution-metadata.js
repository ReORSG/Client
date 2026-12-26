import {assetPolicy, boundary, digest, fail, fetchBytes, ok, readBoundedBody, readOpfsFileIfPresent} from "../../shared/io.js";
import {DICTIONARY_DIGESTS_PATH, GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "../../game-data/catalog/asset-source.js";
import {corruptData, missingData} from "./distribution-errors.js";
import {staticManifestPath, staticPrefix} from "../cache/distribution-cache-names.js";
import {checkPublishedClientBuild} from "../build/runtime/client-build-manifests.js";
import {cacheDistributionManifest, manifestHashHeader, manifestPlacementInput} from "../cache/distribution-files.js";
import {buildStorageParts} from "../build/runtime/client-build-storage.js";
import {projectBuildMetadata} from "./distribution-manifest-projection.js";

export function readStagedDistributionMetadata(staged) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const readJson = path => JSON.parse(decoder.decode(staged.get(path)));
  const runtimeConfig = readJson("runtime_config.json");
  const sceneIndex = readJson("assets/scene/scene_index.json");
  const gameAssetsSource = staged.has(GAME_ASSETS_SOURCE_PATH) ? readJson(GAME_ASSETS_SOURCE_PATH) : null;
  return {
    runtimeConfig, sceneIndex, gameAssetsSource,
    gameAssetsMetadata:{
      manifest:staged.get(GAME_ASSETS_MANIFEST_PATH),
      dictionaryDigests:staged.get(DICTIONARY_DIGESTS_PATH),
    },
  };
}

function clientBuildUpdateRequired(path, currentId, publishedId) {
  return {...fail("別のClient Buildが公開されています。現在のBuildを保持しました。"),
    kind:"deferred", code:"CLIENT_BUILD_UPDATE_REQUIRED", path,
    logContext:{expected_build_id:currentId, actual_build_id:publishedId}};
}

export async function checkDistributionRevision(activeBuild) {
  const published = await checkPublishedClientBuild(activeBuild);
  if (!published.ok) return published;
  if (published.value.changed)
    return clientBuildUpdateRequired(staticManifestPath, activeBuild?.id, published.value.id);
  return ok({changed:false});
}

export async function readDistributionManifest({
  activeName, reuseActive, manifestPath, manifestUrl, networkOnly, limit,
  signal, stageRevision, expectedRevision, clientBuildId, activeBuild,
}) {
  const context = {source:reuseActive ? "active_cache" : "network",
    has_active:activeName !== null, redownload:networkOnly, ready:"client"};
  const corrupt = (diagnostic, stage, extra = {}, path = manifestPath) => ({
    ...corruptData("manifest", path, diagnostic), logContext:{...context, stage, ...extra},
  });
  let downloaded;
  let savedManifestHash;
  let cacheToRestore;
  let manifestCacheFailure;
  if (reuseActive) {
    const activeCache = await caches.open(activeName).catch(error => {
      if (!activeBuild || networkOnly) throw error;
      return null;
    });
    const saved = activeCache && await activeCache.match(manifestUrl).catch(error => {
      if (!activeBuild || networkOnly) throw error;
      return null;
    });
    savedManifestHash = saved?.headers.get(manifestHashHeader);
    if (saved) {
      const read = await boundary(() => readBoundedBody(saved, limit, undefined, signal));
      signal?.throwIfAborted();
      downloaded = read.ok ? read.value : read;
    }
    if (activeBuild) {
      if (!activeCache) manifestCacheFailure = missingData("manifest", manifestPath, "missing_cached_file");
      if (downloaded?.ok && await digest(downloaded.value) === activeBuild.manifestHash) {
        if (savedManifestHash !== activeBuild.manifestHash) {
          savedManifestHash = activeBuild.manifestHash;
          cacheToRestore = activeCache;
        }
      } else {
        const stored = await boundary(async () => {
          const file = await readOpfsFileIfPresent(buildStorageParts(activeBuild.id, manifestPath));
          return file ? readBoundedBody(new Response(file), limit, undefined, signal) : null;
        });
        signal?.throwIfAborted();
        if (!stored.ok || stored.value !== null) {
          downloaded = stored.ok ? stored.value : stored;
          savedManifestHash = activeBuild.manifestHash;
          cacheToRestore = activeCache;
          context.source = "active_opfs";
        }
      }
    }
    if (!downloaded) return {...missingData("manifest", manifestPath, "missing_cached_file"),
      logContext:{...context, stage:"read_manifest"}};
  } else {
    downloaded = await fetchBytes(manifestPath, {networkOnly, limit: limit, signal});
    signal?.throwIfAborted();
  }
  if (!reuseActive && downloaded.kind === "missing")
    return {...downloaded, dataType:"manifest", diagnostic:"missing_published_manifest",
      code: "CLIENT_DISTRIBUTION_MANIFEST_MISSING",
      logContext:{...context, stage:"fetch_manifest"},
      startupMessage: "起動に必要な配布目録がサーバーにありません。テスト配信をビルドし直し、最初のページから開いてください。"};
  if (downloaded.diagnostic === "size_mismatch")
    return corrupt("json_size_limit_exceeded", "read_manifest", {
      expected_size:limit, actual_size:downloaded.actualSize, http_status:downloaded.httpStatus,
    });
  if (!downloaded.ok) return {...downloaded, dataType:"manifest", path:downloaded.path ?? manifestPath,
    exception:downloaded.exception,
    logContext:{...context, stage:reuseActive ? "read_manifest" : "fetch_manifest"}};
  const manifestHash = await digest(downloaded.value);
  const measured = {actual_size:downloaded.value.byteLength, actual_sha256:manifestHash,
    http_status:downloaded.httpStatus};
  if (stageRevision && expectedRevision !== manifestHash)
    return {...fail("確認中に配布目録が更新されました。もう一度修正版を確認してください。"),
      dataType:"manifest", path:manifestPath, diagnostic:"revision_changed_during_download",
      logContext:{...context, ...measured, stage:"compare_candidate_revision", expected_sha256:expectedRevision}};
  if (reuseActive && savedManifestHash !== manifestHash)
    return corrupt("raw_manifest_hash_mismatch", "verify_manifest_hash",
      {...measured, expected_sha256:savedManifestHash, active_revision:activeName?.slice(staticPrefix.length)});
  const parsed = await boundary(() => new TextDecoder("utf-8", {fatal: true}).decode(downloaded.value));
  if (!parsed.ok) return {...corrupt("invalid_json", "decode_manifest", measured), exception:parsed.exception};
  const document = await boundary(() => JSON.parse(parsed.value));
  if (!document.ok) return corrupt("invalid_json", "decode_manifest", measured);
  const versioned = [3, 4].includes(document.value?.schema_version);
  if (activeBuild && !versioned)
    return corrupt("invalid_static_manifest_identity", "validate_manifest_schema", measured);
  const identity = assetPolicy(versioned ? "distributedBuildManifest" : "staticManifestV2", parsed.value);
  if (!identity.ok) return corrupt(identity.error, "validate_manifest_schema", measured);
  if (versioned && (!activeBuild || !reuseActive || stageRevision))
    return corrupt("missing_verified_build_reference", "select_fixed_build", measured);
  if (versioned && (activeBuild.id !== identity.value.client_build_id || activeBuild.manifestHash !== manifestHash))
    return corrupt("active_build_manifest_conflict", "select_fixed_build",
      {...measured, expected_build_id:activeBuild.id, actual_build_id:identity.value.client_build_id,
        expected_sha256:activeBuild.manifestHash});
  if (!stageRevision && String(identity.value.client_build_id) !== clientBuildId)
    return corrupt("client_build_id_mismatch", "compare_build_ids",
      {...measured, expected_build_id:Number(clientBuildId), actual_build_id:identity.value.client_build_id});
  const {files} = versioned ? identity.value : document.value;
  const manifest = manifestPlacementInput(manifestHash, files);
  if (manifest.files.some(entry => entry.path === manifestPath))
    return corrupt("invalid_manifest_entry", "validate_manifest_entries", measured);
  const planned = assetPolicy(versioned ? "fixedBuildPlacement" : "manifest", JSON.stringify(manifest));
  if (!planned.ok) return corrupt(planned.error, "plan_manifest_paths", measured);
  if (planned.value.invalid_path) return corrupt("unmanaged_asset_path", "plan_manifest_paths", measured, planned.value.invalid_path);
  let buildMetadata;
  if (activeBuild && (identity.value.schema_version === 4 || activeBuild.gameAssetsHash !== undefined)) {
    buildMetadata = new Map();
    projectBuildMetadata(identity.value, buildMetadata);
    const actual = await digest(buildMetadata.get(GAME_ASSETS_MANIFEST_PATH));
    signal?.throwIfAborted();
    if (actual !== activeBuild.gameAssetsHash)
      return corrupt("game_assets_manifest_mismatch", "verify_active_game_assets",
        {expected_sha256:activeBuild.gameAssetsHash, actual_sha256:actual}, GAME_ASSETS_MANIFEST_PATH);
  }
  signal?.throwIfAborted();
  if (cacheToRestore) {
    const attempt = await boundary(async () => {
      await cacheDistributionManifest(cacheToRestore, manifestUrl, downloaded.value, manifestHash);
      const restored = await cacheToRestore.match(manifestUrl);
      const readback = restored && await readBoundedBody(restored, limit, undefined, signal);
      return {restored, readback};
    });
    signal?.throwIfAborted();
    const {restored, readback} = attempt.ok ? attempt.value : {};
    if (!readback?.ok || readback.value.byteLength !== downloaded.value.byteLength ||
        restored.headers.get(manifestHashHeader) !== manifestHash ||
        await digest(readback.value) !== manifestHash) {
      manifestCacheFailure = {...corrupt("manifest_cache_readback_failed", "verify_restored_manifest",
        {expected_sha256:manifestHash}), exception:attempt.exception ?? readback?.exception};
      if (networkOnly) return manifestCacheFailure;
    }
    signal?.throwIfAborted();
  }
  return ok({bytes: downloaded.value, manifestHash, identity: identity.value, manifest, planned: planned.value,
    files, versioned, buildMetadata, manifestCacheFailure});
}
