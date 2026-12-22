import {assetPolicy, boundary, digest, fetchBytes, ok, readBoundedBody, readOpfsFileIfPresent} from "../../shared/io.js";
import {corruptData, missingData} from "../distribution/distribution-errors.js";
import {buildCandidatePrefix, staticManifestPath} from "../distribution/distribution-cache-names.js";
import {buildStorageParts, preparedBuildFor} from "./client-build-storage.js";

export async function checkPublishedClientBuild(activeBuild, signal, pendingResponse) {
  const path = staticManifestPath;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes(path, {updateManifest:true, limit:limit.value, signal, pendingResponse});
  if (received.diagnostic === "size_mismatch")
    return {...corruptData("manifest", path, "json_size_limit_exceeded"), logContext:{
      stage:"fetch_published_manifest", expected_size:limit.value, actual_size:received.actualSize,
      http_status:received.httpStatus,
    }};
  if (!received.ok) return {...received, diagnostic:received.diagnostic ?? "manifest_request_failed"};
  const manifestHash = await digest(received.value);
  const measured = {actual_sha256:manifestHash, actual_size:received.value.byteLength, http_status:received.httpStatus};
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return {...corruptData("manifest", path, "invalid_json"), exception:decoded.exception,
    logContext:{...measured, stage:"decode_published_manifest"}};
  const identity = assetPolicy("distributedBuildTransportManifest", decoded.value);
  if (!identity.ok) return {...corruptData("manifest", path, identity.error),
    logContext:{...measured, stage:"validate_manifest_schema"}};
  const id = identity.value.client_build_id;
  if (activeBuild?.id === id && activeBuild.manifestHash !== manifestHash)
    return {...corruptData("manifest", path, "client_build_manifest_conflict"), logContext:{
      ...measured, stage:"compare_active_and_published_manifest", actual_build_id:id,
      expected_build_id:activeBuild.id, expected_sha256:activeBuild.manifestHash,
    }};
  const fixedPath = `builds/${id}/${path}`;
  const fixed = await fetchBytes(fixedPath, {updateManifest:true, limit:limit.value, signal});
  if (!fixed.ok) return fixed;
  const lookup = new Uint8Array(fixed.value);
  const latest = new Uint8Array(received.value);
  if (lookup.length !== latest.length || lookup.some((byte, index) => byte !== latest[index])) {
    const actual = await digest(fixed.value);
    signal?.throwIfAborted();
    return {...corruptData("manifest", fixedPath, "fixed_build_manifest_conflict"), actual_build_id:id,
      logContext:{stage:"compare_published_and_fixed_manifest", expected_sha256:manifestHash,
        actual_sha256:actual, expected_size:latest.length, actual_size:lookup.length}};
  }
  return ok({id, manifestHash, changed:activeBuild?.id !== id,
    bytes:received.value, files:identity.value.files, generation:identity.value});
}

export async function readFixedClientBuild(activeBuild, signal, initialScope) {
  return verifiedFixedClientBuild(activeBuild, signal, initialScope ? "cache" : "network", (path, limit) =>
    initialScope ? readCachedFixedManifest(buildCandidatePrefix + activeBuild.manifestHash, initialScope, limit,
      signal, "initial_candidate_manifest_missing")
      : fetchBytes(path, {updateManifest:true, limit, signal}));
}

export async function readCachedRepairClientBuild(activeBuild, scope, signal) {
  if (activeBuild.cacheName) {
    const active = await verifiedFixedClientBuild(activeBuild, signal, "cache", (_path, limit) =>
      readCachedFixedManifest(activeBuild.cacheName, scope, limit, signal, "active_manifest_missing"));
    if (active.ok || active.kind === "storage_full") return active;
  }
  return readFixedClientBuild(activeBuild, signal, scope);
}

export async function readRepairClientBuild(activeBuild, scope, signal) {
  const cached = await readCachedRepairClientBuild(activeBuild, scope, signal);
  if (cached.ok || cached.kind === "storage_full") return cached;
  const stored = await verifiedFixedClientBuild(activeBuild, signal, "opfs", async (_path, limit) => {
    const file = await readOpfsFileIfPresent(buildStorageParts(activeBuild.id, staticManifestPath));
    if (!file) return missingData("manifest", staticManifestPath, "fixed_build_manifest_missing");
    return readBoundedBody(new Response(file), limit, undefined, signal);
  });
  return stored.ok || stored.kind === "storage_full" ? stored : readFixedClientBuild(activeBuild, signal);
}

export async function readPreparedClientBuild(active, scope, signal) {
  const record = preparedBuildFor(await reorsgClientBuildState(), active);
  if (!record) return ok(null);
  const cached = await verifiedFixedClientBuild(record, signal, "cache", (_path, limit) =>
    readCachedFixedManifest(record.cacheName, scope, limit, signal, "prepared_manifest_missing"), {transport:true});
  if (cached.ok || cached.kind === "storage_full") return cached;
  return verifiedFixedClientBuild(record, signal, "opfs", async (_path, limit) => {
    const file = await readOpfsFileIfPresent(buildStorageParts(record.id, staticManifestPath));
    return file ? readBoundedBody(new Response(file), limit, undefined, signal)
      : missingData("manifest", staticManifestPath, "prepared_manifest_missing");
  }, {transport:true});
}

async function verifiedFixedClientBuild(activeBuild, signal, source, readManifest, {transport = false} = {}) {
  const {id, manifestHash} = activeBuild;
  if (!Number.isSafeInteger(id) || id < 1 || !/^[a-f0-9]{64}$/.test(manifestHash))
    return corruptData("manifest", staticManifestPath, "invalid_active_reference");
  const path = `builds/${id}/${staticManifestPath}`;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const read = await boundary(() => readManifest(path, limit.value));
  signal?.throwIfAborted();
  const received = read.ok ? read.value : read;
  const context = {source, expected_sha256:manifestHash, expected_build_id:id};
  if (received.diagnostic === "size_mismatch")
    return {...corruptData("manifest", path, "json_size_limit_exceeded"),
      logContext:{...context, stage:"read_fixed_manifest", actual_size:received.actualSize}};
  if (!received.ok) return {...received, exception:received.exception, path:received.path ?? path,
    kind:received.httpStatus === 410 ? "missing" : received.kind,
    logContext:{...context, stage:"read_fixed_manifest"}};
  const actual = await digest(received.value);
  signal?.throwIfAborted();
  const corrupt = (diagnostic, detail = {}) => ({...corruptData("manifest", path, diagnostic),
    logContext:{...context, stage:"verify_fixed_manifest", actual_sha256:actual,
      actual_size:received.value.byteLength, ...detail}});
  if (actual !== manifestHash) return corrupt("raw_manifest_hash_mismatch");
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return {...corrupt("invalid_utf8"), exception:decoded.exception};
  const parsed = assetPolicy(transport ? "distributedBuildTransportManifest" : "distributedBuildManifest", decoded.value);
  if (!parsed.ok) return corrupt(parsed.error);
  if (parsed.value.client_build_id !== id)
    return corrupt("client_build_id_mismatch", {actual_build_id:parsed.value.client_build_id});
  return ok({id, manifestHash, bytes:received.value, files:parsed.value.files, generation:parsed.value});
}

async function readCachedFixedManifest(cacheName, scope, limit, signal, missingDiagnostic) {
  const cache = await caches.open(cacheName);
  const response = await cache.match(new URL(staticManifestPath, scope));
  if (!response) return missingData("manifest", staticManifestPath, missingDiagnostic);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return {...corruptData("manifest", staticManifestPath, "cached_http_error"),
      httpStatus:response.status};
  }
  signal?.throwIfAborted();
  return readBoundedBody(response, limit, undefined, signal);
}
