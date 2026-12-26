const CLIENT_BUILD_ID = 0;
if (typeof importScripts === "function") importScripts("./build-state.js");
const PREFIX = "reorsg-static-";
const UPDATE_PREFIX = "reorsg-build-candidate-";
const VERSION = /^[a-f0-9]{64}$/;
const MANIFEST = "static_manifest.json";
const GAME_ASSETS_MANIFEST = "game_assets_manifest.json";
const CONTROL_CACHE = "reorsg-active";
const ACTIVE_POINTER = "./active";
const STATIC_ACTIVATION_LOCK = "reorsg-static-activation";
const BUILD_PROTOCOL = 1;
const BOOTSTRAP_PROTOCOL = 1;
const BOOTSTRAP_CACHE = "reorsg-bootstrap";
const BOOTSTRAP_MANIFEST_LIMIT = 8_000_000;
// Older recovery documents did not depend on a stylesheet.
const BOOTSTRAP_STYLE = "bootstrap.css";
const FIXED_BUILD_VERIFIED_TYPES = new Map([
  ["html", "text/html; charset=utf-8"],
  ["javascript", "text/javascript"],
  ["service_worker", "text/javascript"],
  ["wasm", "application/wasm"],
  ["css", "text/css"],
  ["web_app_manifest", "application/manifest+json"],
  ["license", "text/plain; charset=utf-8"],
]);
const FIXED_BUILD_SHELL = [
  ["./index.html", "html"],
  ["./build-state.js", "javascript"],
  ["./data/bootstrap-quest-recovery.js", "javascript"],
  ["./pkg/reorsg_client.js", "javascript"],
  ["./pkg/reorsg_client_bg.wasm", "wasm"],
];
const SCENE_INDEX_PATH = "./assets/scene/scene_index.json";
const FIXED_BUILD_CHARACTER_FALLBACK = ["./assets/fallback_assets/character.png", "fallback_asset"];
const BOOTSTRAP_FILES = new Map([
  ["index.html", "./bootstrap/index.html"],
  ["bootstrap.js", "./bootstrap/bootstrap.js"],
  [BOOTSTRAP_STYLE, "./bootstrap/bootstrap.css"],
  ["manifest.webmanifest", "./manifest.webmanifest"],
  ["shared/error-log.js", "./shared/error-log.js"],
  ["shared/error-log-event.js", "./shared/error-log-event.js"],
  ["shared/error-log-export.js", "./shared/error-log-export.js"],
  ["shared/error-log-storage.js", "./shared/error-log-storage.js"],
  ["shared/asset-import-ui.js", "./shared/asset-import-ui.js"],
]);
const UPDATE_TRIAL_BOOT_TIMEOUT_MS = 30_000;
const TRIAL_PROGRESS_STAGES = new Set(["candidate_navigation", "candidate_host_wasm", "candidate_title_manifest",
  "candidate_module_graph", "candidate_wasm_bytes", "candidate_dictionary", "candidate_title_frame",
  "candidate_frame_module_graph", "candidate_frame_wasm_import", "candidate_frame_wasm_initialize",
  "candidate_frame_renderer_import", "candidate_frame_title_render", "candidate_title_confirm"]);
const trialWatchdogs = new Map();
const bootstrapInstallers = new Map();
const bootstrapRecoveryReaders = new Map();
let candidatePolicy;

function isFixedManifest(manifest) {
  return manifest?.schema_version === 3 || manifest?.schema_version === 4;
}

function bootstrapFailureReason(error) {
  if (error.name === "QuotaExceededError") return "insufficient_storage";
  if (["NotAllowedError", "NotReadableError", "SecurityError"].includes(error.name))
    return "storage_unavailable";
  return error.name;
}

function manifestUrl() {
  return new URL("./" + MANIFEST, self.location);
}
async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digits = "0123456789abcdef";
  let hex = "";
  // Each byte becomes two hex digits: high nibble first, then low nibble.
  for (const byte of digest) hex += digits[byte >>> 4] + digits[byte & 0xf];
  return hex;
}
async function matchesDistributionBytes(bytes, entry) {
  return bytes.byteLength === entry.size_bytes && await sha256(bytes) === entry.sha256;
}
function cacheRevision(name) {
  const revision = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
  return VERSION.test(revision) ? revision : null;
}

async function cachedManifest(cache, revision) {
  const verified = await readCachedManifest(cache, revision);
  if (!verified) return null;
  void verified.response.body?.cancel().catch(() => {});
  return verified.manifest;
}

async function readCachedManifest(cache, revision) {
  const marker = await cache.match(manifestUrl().href).catch(() => null);
  const bytes = await readCachedBytes(marker, BOOTSTRAP_MANIFEST_LIMIT);
  if (!bytes || await sha256(bytes) !== revision) return null;
  const manifest = decodeStoredManifest(bytes);
  if (!manifest) return null;
  // Serve the verified bytes without retaining a second reader on the cache body.
  const response = new Response(bytes, {status:marker.status, statusText:marker.statusText, headers:marker.headers});
  return {manifest, response};
}

async function readCachedBytes(response, limit) {
  if (!response?.ok) {
    void response?.body?.cancel().catch(() => {});
    return null;
  }
  try {
    return await readBootstrapBytes(response, limit);
  } catch {
    void response.body?.cancel().catch(() => {});
    return null;
  }
}

function decodeStoredManifest(bytes) {
  try {
    const manifest = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
    return [2, 3, 4].includes(manifest?.schema_version) && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}
async function bootCacheVerified(cache, name) {
  const revision = cacheRevision(name);
  if (revision === null) return false;
  const manifest = await cachedManifest(cache, revision);
  if (!manifest) return false;
  const required = manifest.files.filter(entry => entry.required_for === "client");
  if (!required.some(entry => entry.path === "./index.html")) return false;
  for (const entry of required) {
    if (!await bootEntryVerified(cache, entry)) return false;
  }
  return true;
}
async function bootEntryVerified(cache, entry) {
  const response = await verifiedBootEntry(cache, entry);
  if (!response) return false;
  void response.body?.cancel().catch(() => {});
  return true;
}
async function verifiedBootEntry(cache, entry) {
  const url = new URL(entry.path, self.location);
  if (url.origin !== self.location.origin) return null;
  const response = await cache.match(url.href).catch(() => null);
  return verifiedCachedBootResponse(response, entry);
}
async function verifiedCachedBootResponse(response, entry) {
  const bytes = await readCachedBytes(response, entry.size_bytes);
  if (!bytes || !await matchesDistributionBytes(bytes, entry)) return null;
  const contentType = FIXED_BUILD_VERIFIED_TYPES.get(entry.kind);
  const verified = new Response(response.body === null ? null : bytes, {
    headers:response.headers, status:response.status, statusText:response.statusText,
  });
  if (contentType) {
    verified.headers.set("Content-Type", contentType);
    verified.headers.set("Cache-Control", "no-store");
  }
  return verified;
}

async function readFixedStorage(id, path, limit, {reportStorageFailure = false} = {}) {
  const parts = path.split("/");
  if (!Number.isSafeInteger(id) || id < 1 ||
      parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))) return null;
  const prefix = parts[0] === "assets" ? [".versions", String(id)] : ["game", "versions", String(id)];
  if (parts[0] === "assets") prefix.unshift(parts.shift());
  parts.unshift(...prefix);
  const name = parts.pop();
  try {
    let directory = await self.navigator.storage.getDirectory();
    for (const part of parts) directory = await directory.getDirectoryHandle(part);
    const file = await (await directory.getFileHandle(name)).getFile();
    return file.size <= limit ? await file.arrayBuffer() : null;
  } catch (error) {
    if (["NotFoundError", "TypeMismatchError"].includes(error.name)) return null;
    if (!reportStorageFailure && bootstrapFailureReason(error) === "storage_unavailable") return null;
    throw error;
  }
}

async function readFixedManifest(active, options) {
  if (!self.navigator?.storage?.getDirectory) return null;
  const bytes = await readFixedStorage(active.id, MANIFEST, BOOTSTRAP_MANIFEST_LIMIT, options);
  if (!bytes || await sha256(bytes) !== active.manifestHash) return null;
  const manifest = decodeStoredManifest(bytes);
  if (!isFixedManifest(manifest) || manifest.client_build_id !== active.id || !Array.isArray(manifest.files))
    return null;
  return {manifest, response:new Response(bytes, {headers:{
    "Content-Type":"application/json", "X-ReORSG-Manifest-SHA256":active.manifestHash,
  }})};
}

async function restoreFixedManifest(cache, active, persist = true) {
  const restored = await readFixedManifest(active);
  if (!restored) return null;
  if (!persist) return restored.manifest;
  await cache.put(manifestUrl().href, restored.response);
  return cachedManifest(cache, active.manifestHash);
}

async function restoreFixedEntry(cache, id, entry, persist = true, options) {
  if (!self.navigator?.storage?.getDirectory) return null;
  const path = entry.path.slice(2);
  const bytes = await readFixedStorage(id, path, entry.size_bytes, options);
  if (!bytes || !await matchesDistributionBytes(bytes, entry)) return null;
  const url = new URL(entry.path, self.registration.scope);
  const types = {html:"text/html; charset=utf-8", css:"text/css", js:"text/javascript", mjs:"text/javascript",
    wasm:"application/wasm", json:"application/json", webmanifest:"application/manifest+json", png:"image/png"};
  const type = FIXED_BUILD_VERIFIED_TYPES.get(entry.kind) ?? types[path.split(".").at(-1)] ?? "application/octet-stream";
  const response = new Response(bytes, {headers:{"Content-Type":type}});
  if (FIXED_BUILD_VERIFIED_TYPES.has(entry.kind)) response.headers.set("Cache-Control", "no-store");
  if (!persist) return response;
  await cache.put(url.href, response);
  return verifiedBootEntry(cache, entry);
}

function missingFixedEntry(manifest, required) {
  return required.find(([path, kind]) =>
    !manifest.files.some(entry => entry.path === path && entry.kind === kind && entry.size_bytes > 0));
}

function hasFixedBuildShell(manifest) {
  return missingFixedEntry(manifest, FIXED_BUILD_SHELL) === undefined;
}

async function startupSceneEntries(cache, manifest) {
  const entry = manifest.files.find(entry => entry.path === SCENE_INDEX_PATH && entry.kind === "scene_index");
  if (!entry) return null;
  const response = await verifiedBootEntry(cache, entry) ?? await restoreFixedEntry(cache, manifest.client_build_id, entry);
  if (!response) return null;
  const index = await response.json().catch(() => null);
  if (!Array.isArray(index?.scenes) || Object.keys(index).length !== 1) return null;
  const listed = new Map(manifest.files.filter(entry => entry.kind === "scene_json").map(entry => [entry.path, entry]));
  const names = new Map();
  const ids = new Set();
  for (const scene of index.scenes) {
    if (!scene || Object.keys(scene).length !== 3 || typeof scene.scene_name !== "string" || typeof scene.path !== "string" ||
        !/^(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*$/.test(scene.scene_name) || scene.scene_name.length > 120 || scene.scene_name.split("/").at(-1) === "scene_index" ||
        !/^\.\/assets\/scene\/(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*\.json$/.test(scene.path) ||
        scene.path !== "./assets/scene/" + scene.scene_name + ".json" || names.has(scene.scene_name) || !listed.delete(scene.path)) return null;
    const digest = await sha256(new TextEncoder().encode(scene.scene_name));
    const id = Number.parseInt(digest.slice(0, 12), 16);
    if (!id || scene.scene_id !== id || ids.has(id)) return null;
    ids.add(id);
    names.set(scene.scene_name, scene.path);
  }
  if (listed.size || !names.has("title") || !names.has("scene_downloading") || !names.has("loading_assets")) return null;
  return [[SCENE_INDEX_PATH, "scene_index"], [names.get("title"), "scene_json"],
    [names.get("scene_downloading"), "scene_json"], [names.get("loading_assets"), "scene_json"]];
}

async function fixedBuildShellFailure(cache, manifest) {
  const startupScenes = await startupSceneEntries(cache, manifest);
  if (!startupScenes) return {reason:"required_shell_entry_missing", path:SCENE_INDEX_PATH};
  const required = [...FIXED_BUILD_SHELL, ...startupScenes, FIXED_BUILD_CHARACTER_FALLBACK];
  const missing = missingFixedEntry(manifest, required);
  if (missing) return {reason:"required_shell_entry_missing", path:missing[0]};
  // Initial progress Scenes and other modules are verified when they are used.
  const titleScenes = startupScenes.filter(([path]) => path === SCENE_INDEX_PATH || path === "./assets/scene/title.json");
  const requiredPaths = new Set([...FIXED_BUILD_SHELL, ...titleScenes, FIXED_BUILD_CHARACTER_FALLBACK]
    .map(([path]) => path));
  requiredPaths.add("./app.js");
  requiredPaths.add("./startup.js");
  for (const entry of manifest.files) {
    if (!requiredPaths.has(entry.path)) continue;
    const cached = await bootEntryVerified(cache, entry);
    const stored = await restoreFixedEntry(null, manifest.client_build_id, entry, false, {reportStorageFailure:true});
    if (!stored) return {reason:cached ? "opfs_shell_file_unverified" : "download_required", path:entry.path};
    if (!cached) {
      await cache.put(bootstrapUrl(entry.path), stored);
      if (!await bootEntryVerified(cache, entry))
        return {reason:"shell_cache_write_unverified", path:entry.path};
    }
  }
  return null;
}
async function activeCache() {
  const control = await caches.open(CONTROL_CACHE);
  const response = await control.match(new URL(ACTIVE_POINTER, self.location).href);
  return response ? response.text() : null;
}
async function matchesActivation(control, {version, operationId, replacement}, active) {
  const journal = await control.match(new URL("./static-update-journal", self.location));
  const record = journal ? await journal.json().catch(() => null) : null;
  return record?.operation_id === operationId && record.stage === "verified" &&
    Boolean(record.replacement) === (replacement === true) &&
    record.target_identity?.unit === "client" && record.target_identity.version === version &&
    record.base_active_revision === active && record.manifest_path === MANIFEST &&
    record.manifest_sha256 === version;
}
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  if (event.data?.type === "bootstrap-recovery-prepare" && event.data.protocol === BOOTSTRAP_PROTOCOL) {
    event.waitUntil(prepareBootstrapRecovery(event.source?.id).then(
      result => event.ports[0]?.postMessage(result),
      error => event.ports[0]?.postMessage({ok:false, reason:error.name})));
    return;
  }
  if (["bootstrap-prepare", "bootstrap-refresh-prepare", "bootstrap-repair-prepare", "bootstrap-replacement-prepare", "bootstrap-prepared-update"].includes(event.data?.type) &&
      event.data.protocol === BOOTSTRAP_PROTOCOL) {
    const port = event.ports[0];
    const controller = new AbortController();
    if (port) port.onmessage = message => {
      if (message.data?.type === "abort") controller.abort();
    };
    const onManifestBoundary = event.data.manifestHeaders === true
      ? stage => port?.postMessage({type:"bootstrap-manifest-boundary", stage}) : undefined;
    event.waitUntil(prepareBootstrapInstall(event.source?.id, event.data.type, controller.signal, onManifestBoundary).then(
      result => port?.postMessage(result),
      error => port?.postMessage(error.bootstrapFailure ?? {ok:false, reason:bootstrapFailureReason(error)}))
      .finally(() => port?.close?.()));
    return;
  }
  if (event.data?.type === "bootstrap-state") {
    if (event.data.protocol !== BOOTSTRAP_PROTOCOL) {
      event.ports[0]?.postMessage({ok:false, reason:"bootstrap_protocol_mismatch"});
      return;
    }
    event.waitUntil(readBootstrapState().then(result => {
      event.ports[0]?.postMessage(result);
      if (result.ok)
        return rememberBootstrap().catch(error => console.warn("BOOTSTRAP_CACHE_UNAVAILABLE", error.name, error.path));
    }, error => event.ports[0]?.postMessage({ok:false,
      reason:bootstrapFailureReason(error)})));
    return;
  }
  if (event.data?.type === "distribution-build") {
    event.ports[0]?.postMessage({clientBuildId: CLIENT_BUILD_ID, protocol:BUILD_PROTOCOL, preparedBuilds:true});
    return;
  }
  if (event.data?.type === "client-build-use-worker" && event.data.buildId === CLIENT_BUILD_ID) {
    event.waitUntil(self.skipWaiting().then(() => event.ports[0]?.postMessage({ok:true})));
    return;
  }
  if (["client-build-status", "client-build-owner", "client-build-release", "client-build-begin",
    "dictionary-update-owner", "dictionary-update-commit",
    "client-build-confirm", "client-build-rollback",
    "client-build-adopt-fixed", "client-build-scene-cleanup-ready", "client-build-trial-progress"].includes(event.data?.type)) {
    event.waitUntil(handleBuildMessage(event)
      .then(result => {
        event.ports[0]?.postMessage(result);
        if (event.data.type === "client-build-begin" && result.ok) return superviseTrial(result);
      },
        error => event.ports[0]?.postMessage({ok:false, reason:error.name})));
    return;
  }
  if (event.data?.type !== "activate" || !VERSION.test(event.data.version)) return;
  event.waitUntil(activateDistribution(event).catch(() => false)
    .then(ok => event.ports[0]?.postMessage({ok})));
});

async function readBootstrapState() {
  let state = await self.reorsgClientBuildState();
  const observed = state.pending;
  if (observed) {
    const expired = trialClock() >= observed.expiresAt;
    const alive = !expired && await self.clients.get(observed.bootClient ?? observed.owner);
    if (!alive || trialClock() >= observed.expiresAt) {
      let peers;
      state = await self.reorsgClientBuildState(current => {
        const pending = current.pending;
        if (!pending || pending.id !== observed.id) return;
        const timedOut = trialClock() >= pending.expiresAt;
        if (!timedOut && (alive || pending.bootClient !== observed.bootClient)) return;
        peers = current.preparing?.peers;
        return interruptedTrial(current, pending, timedOut ? "candidate_startup_timeout" : "candidate_startup_interrupted");
      });
      if (!state.pending) trialWatchdogs.get(observed.id)?.();
      if (peers) await notifyBuildPeers(peers, "client-build-reload");
    }
  }
  if (!state.pending && state.preparing?.owner && !await self.clients.get(state.preparing.owner)) {
    await releaseBuildPeers(state.preparing.owner);
    state = await self.reorsgClientBuildState();
  }
  const {active, pending} = state;
  if (!active || pending) return {ok:true, ready:false, hasActive:Boolean(active), pending:Boolean(pending),
    initialInterrupted:!active && Boolean(state.initialStage)};
  if (await bootstrapUpdateOwnerActive(state))
    return {ok:false, reason:"active_build_update_in_progress"};
  const storage = self.navigator?.storage;
  const root = await storage?.getDirectory?.().catch(error => {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return null;
    throw error;
  });
  if (!root) return {ok:false, reason:"storage_unavailable"};
  const cache = await caches.open(active.cacheName).catch(error => {
    if (error.name === "QuotaExceededError") throw error;
    return null;
  });
  if (!cache) return {ok:false, reason:"storage_unavailable"};
  let cached = await readCachedManifest(cache, active.manifestHash);
  const stored = await readFixedManifest(active, {reportStorageFailure:true});
  const manifest = cached?.manifest ?? stored?.manifest;
  const legacy = manifest?.schema_version === 2 && manifest.client_build_id === active.id;
  let failure;
  if (!manifest) failure = {reason:"download_required", path:MANIFEST};
  else if (!isFixedManifest(manifest) || manifest.client_build_id !== active.id)
    failure = {reason:legacy ? "legacy_build_requires_recovery" : "active_manifest_unverified", path:MANIFEST};
  else if (!stored) failure = {reason:"opfs_manifest_unverified", path:MANIFEST};
  else {
    const hashHeader = "X-ReORSG-Manifest-SHA256";
    if (cached?.response.headers.get(hashHeader) !== active.manifestHash) {
      await cache.put(manifestUrl().href, stored.response);
      cached = await readCachedManifest(cache, active.manifestHash);
      if (cached?.response.headers.get(hashHeader) !== active.manifestHash)
        failure = {reason:"manifest_cache_write_unverified", path:MANIFEST};
    }
    if (!failure) failure = await fixedBuildShellFailure(cache, manifest);
  }
  const latest = await self.reorsgClientBuildState();
  if (latest.pending || latest.active?.id !== active.id || latest.active.manifestHash !== active.manifestHash ||
      latest.active.cacheName !== active.cacheName || latest.active.active_revision !== active.active_revision)
    return {ok:false, reason:"active_build_changed"};
  if (await bootstrapUpdateOwnerActive(latest))
    return {ok:false, reason:"active_build_update_in_progress"};
  const ready = failure === null;
  const prepared = await readPreparedBootstrapBuild(latest).catch(() => null);
  void prepared?.verified.response.body?.cancel().catch(() => {});
  return {ok:true, ready, hasActive:true, pending:Boolean(pending),
    fixedBuildId:ready ? active.id : null, ...failure,
    ...(prepared ? {preparedBuild:{id:prepared.record.id, hash:prepared.record.manifestHash,
      previousId:active.id, previousHash:active.manifestHash}} : {})};
}

function preparedBuildRecord(state) {
  const record = state.preparedBuild;
  const active = state.active;
  if (!active || !validBootstrapBuildId(record?.id) || record.id === active.id ||
      !VERSION.test(record.manifestHash) || record.baseId !== active.id || record.baseHash !== active.manifestHash ||
      Object.hasOwn(state.committed ?? {}, record.id)) return null;
  return {...record, cacheName:UPDATE_PREFIX + record.manifestHash};
}

async function readPreparedBootstrapBuild(state) {
  const record = preparedBuildRecord(state);
  if (!record || state.pending || state.preparing || state.dictionaryJournal) return null;
  const cache = await caches.has(record.cacheName) ? await caches.open(record.cacheName) : null;
  const verified = (cache && await readCachedManifest(cache, record.manifestHash)) ??
    await readFixedManifest(record);
  if (!isFixedManifest(verified?.manifest) || verified.manifest.client_build_id !== record.id) return null;
  return {record, verified};
}

async function bootstrapUpdateOwnerActive({preparing, dictionaryJournal}) {
  const owner = preparing?.owner ?? dictionaryJournal?.owner;
  return Boolean(owner && await self.clients.get(owner));
}

function bootstrapUrl(path) {
  return new URL(path, self.registration.scope).href;
}

function bootstrapCacheUrl(revision, path) {
  return bootstrapUrl(`__bootstrap_cache/${revision}/${path}`);
}

async function rememberBootstrap() {
  if (!self.navigator.locks) throw new Error("Bootstrap cache lock is unavailable");
  return self.navigator.locks.request("reorsg-bootstrap-cache", saveBootstrap);
}

async function readBootstrapBytes(response, limit) {
  if (!response.ok || !Number.isSafeInteger(limit) || limit < 0)
    throw new Error("Bootstrap response is unavailable");
  if (!response.body) return new Uint8Array();
  const bytes = new Uint8Array(limit);
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return bytes.subarray(0, size);
      if (result.value.byteLength > limit - size) {
        // A cloned response can wait for the other branch before resolving cancellation.
        void reader.cancel().catch(() => {});
        throw Object.assign(new Error("Bootstrap response exceeds the size limit"),
          {actualSize:size + result.value.byteLength});
      }
      bytes.set(result.value, size);
      size += result.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function saveBootstrap() {
  const cache = await caches.open(BOOTSTRAP_CACHE);
  const {active} = await self.reorsgClientBuildState();
  if (!active && validBootstrapBuildId(CLIENT_BUILD_ID)) {
    const marker = await cache.match(manifestUrl().href);
    const revision = marker?.headers.get("X-ReORSG-Manifest-SHA256");
    const manifest = VERSION.test(revision ?? "") ? await cachedManifest(cache, revision) : null;
    // An interrupted first installation must not keep an older recovery shell forever.
    if (manifest && manifest.client_build_id !== CLIENT_BUILD_ID) {
      await downloadBootstrap(cache);
      return;
    }
  }
  for (const path of BOOTSTRAP_FILES.keys()) {
    if (!await readBootstrapFile(path)) {
      if (active) await saveActiveBootstrap(cache, active);
      else await downloadBootstrap(cache);
      return;
    }
  }
}

async function saveActiveBootstrap(cache, active) {
  const source = await caches.has(active.cacheName) ? await caches.open(active.cacheName) : null;
  const cached = source && await readCachedManifest(source, active.manifestHash);
  const stored = cached ?? await readCachedManifest(cache, active.manifestHash) ?? await readFixedManifest(active);
  if (!isFixedManifest(stored?.manifest) || stored.manifest.client_build_id !== active.id) return false;
  const files = new Map();
  for (const [path, relative] of BOOTSTRAP_FILES) {
    const entry = stored.manifest.files.find(file => file.path === relative);
    if (!entry || entry.size_bytes > BOOTSTRAP_MANIFEST_LIMIT) return false;
    const saved = await verifiedCachedBootResponse(await cache.match(bootstrapCacheUrl(active.manifestHash, path)), entry);
    const response = saved ?? (source && await verifiedBootEntry(source, entry)) ??
      await restoreFixedEntry(null, active.id, entry, false);
    if (!response) return false;
    files.set(path, {entry, response});
  }
  return publishBootstrap(cache, active.manifestHash, await stored.response.arrayBuffer(), files,
    async () => matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), active));
}

function bootstrapManifestFailure(reason, path, httpStatus, logContext) {
  return Object.assign(new Error(reason), {path,
    bootstrapFailure:{ok:false, reason, path, httpStatus, logContext}});
}

async function readBootstrapManifestBytes(response, path) {
  try {
    return await readBootstrapBytes(response, BOOTSTRAP_MANIFEST_LIMIT);
  } catch (error) {
    if (Number.isSafeInteger(error.actualSize))
      throw bootstrapManifestFailure("json_size_limit_exceeded", path, response.status, {
        stage:"read_manifest", expected_size:BOOTSTRAP_MANIFEST_LIMIT, actual_size:error.actualSize,
      });
    throw error;
  }
}

function validBootstrapBuildId(id) {
  // The Build ID is an unsigned six-byte SHA-256 prefix, with zero reserved.
  return Number.isSafeInteger(id) && id > 0 && id < 2 ** 48;
}

async function parseBootstrapManifest(raw, path, status) {
  const context = {stage:"validate_manifest_schema", actual_size:raw.byteLength};
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(raw));
  } catch {
    throw bootstrapManifestFailure("invalid_json", path, status, context);
  }
  await validateBootstrapManifestIdentity(manifest, path, status, context);
  return manifest;
}

async function validateBootstrapManifestIdentity(manifest, path, status, context) {
  if (!isFixedManifest(manifest) || !validBootstrapBuildId(manifest.client_build_id) ||
      typeof manifest.client_version !== "string" || !manifest.client_version || !Array.isArray(manifest.files))
    throw bootstrapManifestFailure("invalid_static_manifest_identity", path, status, context);
  // Build ID = unsigned big-endian integer of the first six SHA-256 bytes of the UTF-8 Version.
  const versionHash = await sha256(new TextEncoder().encode(manifest.client_version));
  const id = Number.parseInt(versionHash.slice(0, 12), 16);
  if (id !== manifest.client_build_id)
    throw bootstrapManifestFailure("client_build_id_mismatch", path, status, {
      ...context, expected_build_id:id, actual_build_id:manifest.client_build_id,
    });
}

async function fixedBootstrapRelease(signal, onHeaders) {
  const options = {cache:"no-store", mode:"same-origin", redirect:"error", signal};
  const latest = await fetch(bootstrapUrl(MANIFEST), options);
  onHeaders?.();
  if (!latest.ok)
    throw bootstrapManifestFailure("published_build_manifest_request_failed", MANIFEST, latest.status,
      {stage:"fetch_published_manifest"});
  const raw = await readBootstrapManifestBytes(latest, MANIFEST);
  const manifest = await parseBootstrapManifest(raw, MANIFEST, latest.status);
  const directory = `builds/${manifest.client_build_id}/`;
  const base = bootstrapUrl(directory);
  const pinned = await fetch(new URL(MANIFEST, base), options);
  const hash = await sha256(raw);
  const expected = {actual_build_id:manifest.client_build_id, expected_sha256:hash, expected_size:raw.byteLength};
  if (!pinned.ok)
    throw bootstrapManifestFailure("fixed_build_manifest_request_failed", directory + MANIFEST, pinned.status,
      {...expected, stage:"fetch_fixed_manifest"});
  const fixed = await readBootstrapManifestBytes(pinned, directory + MANIFEST);
  const actual = await sha256(fixed);
  if (actual !== hash)
    throw bootstrapManifestFailure("fixed_build_manifest_conflict", directory + MANIFEST, pinned.status,
      {...expected, stage:"compare_published_and_fixed_manifest", actual_sha256:actual, actual_size:fixed.byteLength});
  return {base, manifest, hash, raw};
}

async function downloadBootstrap(cache) {
  const {base, manifest, hash, raw} = await fixedBootstrapRelease();
  const options = {cache:"no-store", mode:"same-origin", redirect:"error"};
  const entries = new Map(manifest.files.map(entry => [entry?.path, entry]));
  if (entries.size !== manifest.files.length)
    throw Object.assign(new Error("Duplicate Bootstrap manifest paths"), {path:MANIFEST});
  for (const relative of BOOTSTRAP_FILES.values()) {
    const entry = entries.get(relative);
    if (!entry || !Number.isSafeInteger(entry.size_bytes) ||
        entry.size_bytes < 1 || entry.size_bytes > BOOTSTRAP_MANIFEST_LIMIT || !VERSION.test(entry.sha256))
      throw Object.assign(new Error("Bootstrap file is absent or its metadata is invalid"), {path:relative});
  }
  const files = new Map();
  for (const [path, relative] of BOOTSTRAP_FILES) {
    const entry = entries.get(relative);
    try {
      const response = await fetch(new URL(relative, base), options);
      const bytes = await readBootstrapBytes(response, entry.size_bytes);
      if (!await matchesDistributionBytes(bytes, entry))
        throw new Error("Bootstrap file integrity check failed");
      files.set(path, {entry, response:new Response(bytes, {
        headers:{"Content-Type":response.headers.get("Content-Type") ?? "application/octet-stream"},
      })});
    } catch (cause) {
      throw Object.assign(new Error("Bootstrap file could not be verified", {cause}), {path:relative});
    }
  }
  await publishBootstrap(cache, hash, raw, files, async () => !(await self.reorsgClientBuildState()).active);
}

async function publishBootstrap(cache, hash, raw, files, canPublish) {
  const markerUrl = manifestUrl().href;
  const marker = await cache.match(markerUrl);
  const hashHeader = "X-ReORSG-Manifest-SHA256";
  const current = marker?.headers.get(hashHeader);
  const staged = [];
  const superseded = new Error("Bootstrap source Build changed during publication");
  let publishing = false;
  try {
    for (const [path, {entry, response}] of files) {
      const url = bootstrapCacheUrl(hash, path);
      const existing = await verifiedCachedBootResponse(await cache.match(url), entry);
      if (existing) {
        void existing.body?.cancel().catch(() => {});
        void response.body?.cancel().catch(() => {});
        continue;
      }
      await cache.put(url, response);
      staged.push(url);
      if (!await verifiedCachedBootResponse(await cache.match(url), entry))
        throw Object.assign(new Error("Bootstrap staged file could not be verified"), {path:entry.path});
    }
    // Publish the reference only after the entire recovery set has been written.
    if (!await canPublish()) throw superseded;
    publishing = true;
    await cache.put(markerUrl, new Response(raw, {headers:{[hashHeader]:hash}}));
    const published = await readCachedManifest(cache, hash);
    void published?.response.body?.cancel().catch(() => {});
    if (published?.response.headers.get(hashHeader) !== hash)
      throw Object.assign(new Error("Bootstrap manifest could not be verified after publishing"), {path:MANIFEST});
    if (!await canPublish()) throw superseded;
    return true;
  } catch (error) {
    if (publishing) {
      try {
        if (marker) await cache.put(markerUrl, marker);
        else await cache.delete(markerUrl);
        const restored = await cache.match(markerUrl);
        const restoredHash = restored?.headers.get(hashHeader);
        void restored?.body?.cancel().catch(() => {});
        if (restoredHash !== current || Boolean(restored) !== Boolean(marker))
          throw new Error("Bootstrap manifest rollback could not be verified");
      } catch {
        // The marker may still reference the staged files.
        console.warn("BOOTSTRAP_MARKER_RESTORE_FAILED");
        throw error;
      }
    }
    if (current !== hash) {
      const cleanup = await Promise.allSettled(staged.map(url => cache.delete(url)));
      if (cleanup.some(result => result.status === "rejected"))
        console.warn("BOOTSTRAP_STAGE_CLEANUP_FAILED");
    }
    if (error === superseded) return false;
    throw error;
  }
}

async function prepareBootstrapInstall(clientId, request = "bootstrap-prepare", signal, onManifestBoundary) {
  const refreshInitial = request === "bootstrap-refresh-prepare";
  const repair = request !== "bootstrap-prepare" && !refreshInitial;
  const state = await self.reorsgClientBuildState();
  if (!clientId || Boolean(state.active) !== repair || state.pending || state.preparing || state.dictionaryJournal)
    return {ok:false, reason:"initial_install_unavailable"};
  if (request === "bootstrap-prepared-update") {
    const prepared = await readPreparedBootstrapBuild(state);
    if (!prepared) return {ok:false, reason:"prepared_build_unavailable"};
    const {record, verified} = prepared;
    const cache = await caches.open(record.cacheName);
    await cache.put(manifestUrl().href, verified.response);
    signal?.throwIfAborted();
    const latest = await self.reorsgClientBuildState();
    if (!matchesBootstrapRecoveryBuild(latest, state.active) ||
        preparedBuildRecord(latest)?.manifestHash !== record.manifestHash)
      return {ok:false, reason:"prepared_build_changed"};
    bootstrapRecoveryReaders.delete(clientId);
    bootstrapInstallers.set(clientId, {hash:record.manifestHash, base:state.active, localOnly:true});
    return {ok:true, id:record.id, hash:record.manifestHash, previousId:state.active.id,
      previousHash:state.active.manifestHash, activeRevision:state.active.active_revision};
  }
  if (refreshInitial) {
    if (!self.navigator.locks) return {ok:false, reason:"storage_unavailable"};
    return self.navigator.locks.request("reorsg-bootstrap-install", {mode:"exclusive", ifAvailable:true}, lock =>
      lock ? prepareInitialBootstrapInstall(clientId, signal, onManifestBoundary, true)
        : {ok:false, reason:"initial_install_unavailable"});
  }
  if (!repair) return prepareInitialBootstrapInstall(clientId, signal, onManifestBoundary);
  const activeCacheName = state.active.cacheName;
  const cached = request !== "bootstrap-replacement-prepare" && activeCacheName && await caches.has(activeCacheName)
    ? await readCachedManifest(await caches.open(activeCacheName), state.active.manifestHash) : null;
  const legacy = cached?.manifest.schema_version === 2 && cached.manifest.client_build_id === state.active.id;
  const local = request !== "bootstrap-replacement-prepare" && !legacy
    ? (isFixedManifest(cached?.manifest) && cached.manifest.client_build_id === state.active.id
      ? cached : await readFixedManifest(state.active)) : null;
  let release = legacy || request === "bootstrap-replacement-prepare" ? {reason:"fixed_build_unavailable"}
    : local ? {hash:state.active.manifestHash, manifest:local.manifest, raw:await local.response.arrayBuffer()}
    : await fixedActiveBootstrapRelease(state.active, signal);
  const replacing = release.reason === "fixed_build_unavailable";
  if (replacing) {
    try { release = await fixedBootstrapRelease(signal); }
    catch (error) { return error.bootstrapFailure ?? {ok:false, reason:"replacement_build_unavailable"}; }
    if (release.manifest.client_build_id === state.active.id)
      return {ok:false, reason:release.hash === state.active.manifestHash
        ? "fixed_build_unavailable" : "fixed_build_manifest_conflict"};
  }
  if (!release.raw) return release;
  signal?.throwIfAborted();
  await cacheBootstrapManifest(release.hash, release.raw);
  if (!matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), state.active))
    return {ok:false, reason:"active_build_changed"};
  signal?.throwIfAborted();
  bootstrapRecoveryReaders.delete(clientId);
  bootstrapInstallers.set(clientId, {hash:release.hash, base:state.active});
  const activeRevision = state.active.active_revision;
  return {ok:true, id:release.manifest.client_build_id, hash:release.hash,
    ...(activeRevision === undefined ? {} : {activeRevision}),
    ...(replacing ? {replacing:true, previousId:state.active.id, previousHash:state.active.manifestHash} : {})};
}

async function prepareInitialBootstrapInstall(clientId, signal, onManifestBoundary, refreshRelease = false) {
  const available = state => !state.active && !state.pending && !state.preparing && !state.dictionaryJournal;
  const unavailable = () => ({ok:false, reason:"initial_install_unavailable"});
  let state = await self.reorsgClientBuildState(current => {
    signal?.throwIfAborted();
    if (available(current) && !current.initialStage)
      return {...current, initialStage:{phase:"selecting"}};
  });
  if (!available(state)) return unavailable();
  if (state.initialStage?.phase === "selecting" || refreshRelease) {
    const previous = state.initialStage;
    const release = await fixedBootstrapRelease(signal, () => onManifestBoundary?.("headers"));
    signal?.throwIfAborted();
    const stage = {phase:"staged", id:release.manifest.client_build_id, manifestHash:release.hash};
    if (previous?.phase === "staged" && previous.id === stage.id && previous.manifestHash !== stage.manifestHash)
      return {ok:false, reason:"fixed_build_manifest_conflict"};
    await cacheBootstrapManifest(stage.manifestHash, release.raw);
    state = await self.reorsgClientBuildState(current => {
      signal?.throwIfAborted();
      const selected = current.initialStage;
      if (available(current) && selected?.phase === "selecting" && previous?.phase === "selecting")
        return {...current, initialStage:stage};
      if (refreshRelease && available(current) && selected?.phase === "staged" &&
          selected.id === previous?.id && selected.manifestHash === previous.manifestHash &&
          selected.manifestHash !== stage.manifestHash)
        return {...current, initialStage:stage};
    });
    if (refreshRelease && (state.initialStage?.id !== stage.id || state.initialStage.manifestHash !== stage.manifestHash))
      return unavailable();
  } else onManifestBoundary?.("resume");
  signal?.throwIfAborted();
  if (!available(state)) return unavailable();
  const stage = state.initialStage;
  if (stage?.phase !== "staged" || !validBootstrapBuildId(stage.id) ||
      !VERSION.test(stage.manifestHash)) return {ok:false, reason:"invalid_initial_stage"};
  const {id, manifestHash:hash} = stage;
  const cache = await caches.open(UPDATE_PREFIX + hash);
  const manifest = await cachedManifest(cache, hash) ?? await restoreFixedManifest(cache, stage);
  signal?.throwIfAborted();
  if (!isFixedManifest(manifest) || manifest.client_build_id !== id) {
    const fixed = await fixedActiveBootstrapRelease(stage, signal);
    if (!fixed.raw) return fixed;
    signal?.throwIfAborted();
    await cacheBootstrapManifest(stage.manifestHash, fixed.raw);
  } else {
    await validateBootstrapManifestIdentity(manifest, `builds/${id}/${MANIFEST}`, undefined, {
      stage:"validate_manifest_schema", source:"cache", expected_sha256:hash,
    });
  }
  signal?.throwIfAborted();
  bootstrapRecoveryReaders.delete(clientId);
  bootstrapInstallers.set(clientId, {hash, base:null});
  return {ok:true, id, hash, ...(refreshRelease ? {refreshDictionary:true} : {})};
}

async function cacheBootstrapManifest(manifestHash, raw) {
  const cache = await caches.open(UPDATE_PREFIX + manifestHash);
  await cache.put(manifestUrl().href, new Response(raw, {headers:{
    "Content-Type":"application/json", "X-ReORSG-Manifest-SHA256":manifestHash,
  }}));
  if (!await cachedManifest(cache, manifestHash))
    throw bootstrapManifestFailure("manifest_cache_write_unverified", MANIFEST, undefined,
      {stage:"verify_cached_manifest", expected_sha256:manifestHash});
}

async function fixedActiveBootstrapRelease({id, manifestHash:hash}, signal) {
  if (!validBootstrapBuildId(id) || !VERSION.test(hash))
    return {ok:false, reason:"invalid_active_reference"};
  const path = `builds/${id}/${MANIFEST}`;
  const response = await fetch(bootstrapUrl(path), {
    cache:"no-store", mode:"same-origin", redirect:"error", signal,
  });
  const logContext = {stage:"fetch_fixed_manifest", expected_build_id:id, expected_sha256:hash};
  const failure = (reason, detail = {}) => ({ok:false, reason, path, httpStatus:response.status,
    logContext:{...logContext, ...detail}});
  if (!response.ok) return failure([404, 410].includes(response.status)
    ? "fixed_build_unavailable" : "fixed_build_manifest_request_failed");
  const raw = await readBootstrapManifestBytes(response, path);
  const actual = await sha256(raw);
  if (actual !== hash) return failure("fixed_build_manifest_conflict", {
    stage:"verify_fixed_manifest", actual_sha256:actual, actual_size:raw.byteLength,
  });
  const manifest = await parseBootstrapManifest(raw, path, response.status);
  if (manifest.client_build_id !== id)
    return failure("client_build_id_mismatch", {
      stage:"validate_manifest_schema", actual_build_id:manifest.client_build_id,
    });
  return {raw, hash, manifest};
}

function matchesBootstrapRecoveryBuild({active, pending, preparing, dictionaryJournal}, build) {
  return active?.id === build.id && active.manifestHash === build.manifestHash &&
    active.active_revision === build.active_revision && active.cacheName === build.cacheName &&
    active.gameAssetsHash === build.gameAssetsHash &&
    active.dictionary?.generation_id === build.dictionary?.generation_id &&
    active.dictionary?.dictionary_version === build.dictionary?.dictionary_version &&
    active.dictionary?.manifest_sha256 === build.dictionary?.manifest_sha256 &&
    !pending && !preparing && !dictionaryJournal;
}

async function bootstrapInstallerCurrent(clientId, session) {
  const current = !session.base ||
    matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), session.base);
  return current && bootstrapInstallers.get(clientId) === session;
}

async function serveBootstrapInstallFile(clientId, hash, request) {
  const session = bootstrapInstallers.get(clientId);
  const install = session?.hash === hash;
  const recovery = bootstrapRecoveryReaders.get(clientId);
  const name = install ? UPDATE_PREFIX + hash : recovery?.manifestHash === hash ? recovery.cacheName : null;
  if (!name || (install && !await caches.has(name))) return Response.error();
  if (install && !await bootstrapInstallerCurrent(clientId, session)) return Response.error();
  if (!install) {
    if (!matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), recovery)) {
      bootstrapRecoveryReaders.delete(clientId);
      return Response.error();
    }
  }
  const relative = request.url.slice(bootstrapUrl(`__bootstrap_install/${hash}/`).length);
  const cache = await caches.open(name).catch(error => {
    if (install) throw error;
    return null;
  });
  const cached = cache && await cachedManifest(cache, hash);
  const manifest = cached ?? (install ? null : await restoreFixedManifest(null, recovery, false));
  const entry = manifest?.files.find(file => file.path === "./" + relative);
  if (!entry || !entryUrls([entry]).has(bootstrapUrl(relative))) return Response.error();
  const verified = (cache && await verifiedBootEntry(cache, entry)) ??
    (install && isFixedManifest(manifest) ? await restoreFixedEntry(cache, manifest.client_build_id, entry) : null);
  if (!install) {
    const response = verified ?? (isFixedManifest(manifest)
      ? await restoreFixedEntry(cache, recovery.id, entry, false) : null);
    if (!matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), recovery)) {
      bootstrapRecoveryReaders.delete(clientId);
      return Response.error();
    }
    return response ?? Response.error();
  }
  if (verified) return await bootstrapInstallerCurrent(clientId, session) ? verified : Response.error();
  if (session.localOnly && self.navigator?.onLine === false) return Response.error();
  const state = await self.reorsgClientBuildState();
  const active = state.active;
  if (active?.id === manifest.client_build_id && active.manifestHash === hash &&
      matchesBootstrapRecoveryBuild(state, active) && await caches.has(active.cacheName)) {
    const savedCache = await caches.open(active.cacheName).catch(() => null);
    const saved = savedCache && await verifiedBootEntry(savedCache, entry);
    if (!matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), active)) return Response.error();
    if (saved) return await bootstrapInstallerCurrent(clientId, session) ? saved : Response.error();
  }
  if (!await bootstrapInstallerCurrent(clientId, session)) return Response.error();
  const source = bootstrapUrl(`builds/${manifest.client_build_id}/${relative}`);
  const received = await fetch(source, {cache:"no-store", mode:"same-origin", redirect:"error"});
  const bytes = await readBootstrapBytes(received, entry.size_bytes);
  if (!await matchesDistributionBytes(bytes, entry)) return Response.error();
  const response = new Response(bytes, {headers:{"Content-Type":received.headers.get("Content-Type") ?? "application/octet-stream"}});
  await cache.put(bootstrapUrl(relative), response);
  const saved = await verifiedBootEntry(cache, entry);
  return saved && await bootstrapInstallerCurrent(clientId, session) ? saved : Response.error();
}

async function servePackageWorkerFile(hash, name, userImport = false) {
  const active = (await self.reorsgClientBuildState()).active;
  const activeMatch = active?.manifestHash === hash;
  const localOnly = userImport || name.startsWith("user-zip-");
  if (localOnly && !activeMatch) return Response.error();
  const cacheName = activeMatch ? active.cacheName : UPDATE_PREFIX + hash;
  if (!activeMatch && !await caches.has(cacheName)) return Response.error();
  const cache = await caches.open(cacheName).catch(error => {
    if (!localOnly) throw error;
    return null;
  });
  const manifest = (cache && await cachedManifest(cache, hash)) ??
    (activeMatch ? await restoreFixedManifest(cache, active, !localOnly) : null);
  if (!isFixedManifest(manifest) || (activeMatch && manifest.client_build_id !== active.id))
    return Response.error();
  const relative = "data/distribution/packages/" + name;
  const entry = manifest.files.find(file => file.path === "./" + relative && !file.package);
  if (!entry) return Response.error();
  const restored = (cache && await verifiedBootEntry(cache, entry)) ??
    await restoreFixedEntry(cache, manifest.client_build_id, entry, !localOnly);
  if (restored) return restored;
  if (localOnly) return Response.error();
  const source = await fetch(bootstrapUrl(`builds/${manifest.client_build_id}/${relative}`),
    {cache:"no-store", mode:"same-origin", redirect:"error"});
  const bytes = await readBootstrapBytes(source, entry.size_bytes);
  if (!await matchesDistributionBytes(bytes, entry)) return Response.error();
  const response = new Response(bytes, {headers:{"Content-Type":name.endsWith(".wasm")
    ? "application/wasm" : "text/javascript"}});
  await cache.put(bootstrapUrl(relative), response);
  return await verifiedBootEntry(cache, entry) ?? Response.error();
}

async function prepareBootstrapRecovery(clientId) {
  bootstrapRecoveryReaders.delete(clientId);
  const {active, pending, preparing, dictionaryJournal} = await self.reorsgClientBuildState();
  if (pending || preparing || dictionaryJournal)
    return {ok:false, reason:"saved_recovery_update_in_progress"};
  if (!clientId || !active)
    return {ok:false, reason:"saved_recovery_build_unavailable"};
  const cache = await caches.open(active.cacheName).catch(() => null);
  const cached = cache && await cachedManifest(cache, active.manifestHash);
  const manifest = cached ?? await restoreFixedManifest(null, active, false);
  const entry = manifest?.files.find(file => file.path === "./data/bootstrap-quest-recovery.js");
  if (manifest?.client_build_id !== active.id || !entry)
    return {ok:false, reason:"saved_recovery_build_unavailable"};
  const verified = cache && await bootEntryVerified(cache, entry);
  if (!verified && (!isFixedManifest(manifest) || !await restoreFixedEntry(null, active.id, entry, false)))
    return {ok:false, reason:"saved_recovery_build_unavailable"};
  if (!matchesBootstrapRecoveryBuild(await self.reorsgClientBuildState(), active))
    return {ok:false, reason:"saved_recovery_build_changed"};
  bootstrapInstallers.delete(clientId);
  bootstrapRecoveryReaders.set(clientId, active);
  const assetImportProtocol = manifest.files.some(file => file.path === "./data/recovery-zip-import.js") ? 2 : 1;
  return {ok:true, id:active.id, hash:active.manifestHash, activeRevision:active.active_revision, assetImportProtocol};
}

async function verifiedBootstrapStyle(manifest, cached) {
  const entry = manifest.files.find(file => file.path === BOOTSTRAP_FILES.get(BOOTSTRAP_STYLE));
  if (!entry || entry.size_bytes > BOOTSTRAP_MANIFEST_LIMIT) return null;
  if (cached) return cached;
  if ((await self.reorsgClientBuildState()).active) return null;
  try {
    const url = bootstrapUrl(`builds/${manifest.client_build_id}/${entry.path.slice(2)}`);
    const response = await fetch(url, {cache:"no-store", mode:"same-origin", redirect:"error"});
    const bytes = await readBootstrapBytes(response, entry.size_bytes);
    if (await matchesDistributionBytes(bytes, entry))
      return new Response(bytes, {headers:{"Content-Type":"text/css"}});
  } catch (error) {
    console.warn("BOOTSTRAP_STYLE_UNAVAILABLE", error.name);
  }
  return null;
}

async function bindBootstrapResources(response, manifest) {
  const html = await response.clone().text();
  let boundHtml = html;
  for (const [path, attribute] of [[BOOTSTRAP_STYLE, "href"], ["bootstrap.js", "src"]]) {
    const entry = manifest.files.find(file => file.path === BOOTSTRAP_FILES.get(path));
    if (entry) boundHtml = boundHtml.replace(`${attribute}="./${path}"`,
      `${attribute}="./${path}?bootstrap_sha256=${entry.sha256}"`);
  }
  if (boundHtml === html) return response;
  const bound = new Response(boundHtml, {headers:response.headers});
  for (const header of ["Content-Length", "Content-Encoding", "ETag", "Content-Digest"])
    bound.headers.delete(header);
  bound.headers.set("Content-Type", "text/html; charset=utf-8");
  return bound;
}

async function readBootstrapFile(path, {navigation = false, onlineRepair = false, fileHash} = {}) {
  if (!BOOTSTRAP_FILES.has(path) || !await caches.has(BOOTSTRAP_CACHE)) return null;
  const cache = await caches.open(BOOTSTRAP_CACHE);
  const marker = await cache.match(manifestUrl().href);
  const revision = marker?.headers.get("X-ReORSG-Manifest-SHA256") ?? "";
  if (!VERSION.test(revision)) return null;
  const manifest = await cachedManifest(cache, revision);
  const entry = manifest?.files.find(file => file.path === BOOTSTRAP_FILES.get(path));
  if (!entry || entry.size_bytes > BOOTSTRAP_MANIFEST_LIMIT) return null;
  if (fileHash && entry.sha256 !== fileHash) return null;
  const verified = await verifiedCachedBootResponse(await cache.match(bootstrapCacheUrl(revision, path)), entry) ??
    await verifiedCachedBootResponse(await cache.match(bootstrapUrl(path)), entry);
  if (path === BOOTSTRAP_STYLE && onlineRepair) return verifiedBootstrapStyle(manifest, verified);
  if (!verified || !navigation || path !== "index.html") return verified;
  return bindBootstrapResources(verified, manifest);
}

async function readActiveBootstrapFile(path, navigation = false, fileHash) {
  if (!BOOTSTRAP_FILES.has(path) || typeof self.reorsgClientBuildState !== "function") return null;
  const {active} = await self.reorsgClientBuildState();
  if (!active) return null;
  const exists = await caches.has(active.cacheName).catch(() => false);
  const cache = exists ? await caches.open(active.cacheName).catch(() => null) : null;
  const cached = cache && await cachedManifest(cache, active.manifestHash);
  const manifest = cached ?? await restoreFixedManifest(cache, active, false);
  if (!isFixedManifest(manifest) || manifest.client_build_id !== active.id) return null;
  let selected = null;
  // Only recovery navigation needs the complete shell. Each resource verifies its own bytes.
  const entries = navigation && path === "index.html" && !fileHash
    ? BOOTSTRAP_FILES : [[path, BOOTSTRAP_FILES.get(path)]];
  for (const [name, relative] of entries) {
    const entry = manifest.files.find(file => file.path === relative);
    if (!entry && name === BOOTSTRAP_STYLE && path !== name) continue;
    if (!entry || entry.size_bytes > BOOTSTRAP_MANIFEST_LIMIT) return null;
    if (fileHash && entry.sha256 !== fileHash) return null;
    const cachedFile = cache && await cache.match(bootstrapUrl(relative)).catch(() => null);
    const cachedResponse = await verifiedCachedBootResponse(cachedFile, entry);
    const response = cachedResponse ?? await restoreFixedEntry(cache, active.id, entry, false);
    if (!response) return null;
    if (name === path) selected = response;
    else void response.body?.cancel().catch(() => {});
  }
  const response = navigation && path === "index.html" ? await bindBootstrapResources(selected, manifest) : selected;
  const {active:latest} = await self.reorsgClientBuildState();
  if (latest?.id === active.id && latest.manifestHash === active.manifestHash &&
      latest.cacheName === active.cacheName) return response;
  void response?.body?.cancel().catch(() => {});
  return null;
}

function initialBuildOptionalEntry(entry, startupScenes) {
  const optionalScene = entry.kind === "scene_json" &&
      /^\.\/assets\/scene\/(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*\.json$/.test(entry.path) &&
      !startupScenes.some(([path]) => path === entry.path);
  const gacha = entry.kind === "gacha_json" &&
    /^\.\/assets\/gacha\/gacha_(rare|normal)_(0|[1-9][0-9]*)\.json$/.test(entry.path);
  const quest = entry.kind === "quest_json" && /^\.\/assets\/quest\/(0|[1-9][0-9]*)\.json$/.test(entry.path);
  return optionalScene || gacha || quest;
}

async function adoptFixedBuild(candidate, clientId, deadline) {
  if (!VERSION.test(candidate?.manifestHash) ||
      candidate.cacheName !== UPDATE_PREFIX + candidate.manifestHash ||
      !Number.isSafeInteger(deadline) || Date.now() >= deadline)
    return {ok:false, reason:"initial_build_mismatch"};
  const session = bootstrapInstallers.get(clientId);
  if (session?.hash !== candidate.manifestHash || session.base || !VERSION.test(candidate.dictionary?.manifest_sha256))
    return {ok:false, reason:"initial_build_mismatch"};
  const cache = await caches.open(candidate.cacheName);
  const manifest = await cachedManifest(cache, candidate.manifestHash);
  if (manifest?.client_build_id !== candidate.id ||
      !isFixedManifest(manifest) || !hasFixedBuildShell(manifest))
    return {ok:false, reason:"invalid_candidate_cache"};
  const startupScenes = await startupSceneEntries(cache, manifest);
  if (!startupScenes) return {ok:false, reason:"invalid_candidate_cache", path:SCENE_INDEX_PATH};
  const missingScene = missingFixedEntry(manifest, startupScenes);
  if (missingScene) return {ok:false, reason:"invalid_candidate_cache", path:missingScene[0],
    logContext:{stage:"verify_startup_scene_manifest", diagnostic:"missing_manifest_entry"}};
  if (!manifest.supported_dictionary_schema_versions?.includes(candidate.dictionary.dictionary_schema_version) ||
      candidate.active_revision !== 1 || !Number.isSafeInteger(candidate.dictionary.generation_id) ||
      candidate.dictionary.generation_id < 1 || !VERSION.test(candidate.gameAssetsHash))
    return {ok:false, reason:"invalid_initial_dictionary"};
  for (const entry of manifest.files) {
    if (initialBuildOptionalEntry(entry, startupScenes) &&
        !await cache.match(new URL(entry.path, self.location).href)) continue;
    if (!await bootEntryVerified(cache, entry)) return {ok:false, reason:"invalid_candidate_cache", path:entry.path,
      logContext:{stage:"verify_initial_build_cache", diagnostic:"missing_or_invalid_cached_file",
        expected_sha256:entry.sha256, expected_size:entry.size_bytes}};
  }
  const state = await self.reorsgClientBuildState(current => {
    const stage = current.initialStage;
    const sameStage = stage?.phase === "staged" &&
      stage.id === candidate.id && stage.manifestHash === candidate.manifestHash;
    const sameDictionary = stage?.dictionary?.hash === candidate.dictionary.manifest_sha256 &&
      stage.dictionary.generation_id === candidate.dictionary.generation_id;
    if (sameStage && sameDictionary && Date.now() < deadline && !current.active && !current.pending &&
        !current.preparing && !current.dictionaryJournal)
      return {...current, initialStage:null, active:candidate, committed:{...current.committed, [candidate.id]:candidate.manifestHash}};
  });
  const adopted = state.active?.manifestHash === candidate.manifestHash &&
    state.active.dictionary?.generation_id === candidate.dictionary.generation_id;
  if (adopted) bootstrapInstallers.delete(clientId);
  return {ok:adopted};
}

async function reserveDictionaryUpdate(clientId, deadline) {
  const state = await self.reorsgClientBuildState(current => {
    if (Number.isSafeInteger(deadline) && Date.now() < deadline &&
        current.active && !current.pending && !current.preparing && !current.dictionaryJournal)
      return {...current, preparing:{owner:clientId, peers:[], mode:"dictionary"}};
  });
  if (state.preparing?.owner !== clientId || state.preparing.mode !== "dictionary")
    return {ok:false, reason:"another_update_active"};
  const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
  if (Date.now() >= deadline || windows.some(client => client.id !== clientId && client.url.startsWith(self.registration.scope))) {
    await releaseBuildPeers(clientId);
    return {ok:false, reason:"other_client_open"};
  }
  return {ok:true, clientId};
}

async function commitDictionaryUpdate(clientId, {baseDictionary, baseRevision, dictionary, operation, expectedRevision, deadline}) {
  if (!Number.isSafeInteger(dictionary?.dictionary_version) || !VERSION.test(dictionary?.manifest_sha256) ||
      !Number.isSafeInteger(dictionary.generation_id) || dictionary.generation_id < 1)
    return {ok:false, reason:"invalid_dictionary_candidate"};
  let committed = false;
  await self.reorsgClientBuildState(current => {
    const active = current.active;
    const revision = active?.active_revision ?? active?.dictionary?.active_revision;
    const journal = current.dictionaryJournal;
    if (!Number.isSafeInteger(deadline) || Date.now() >= deadline || current.pending ||
        current.preparing?.owner !== clientId || current.preparing.mode !== "dictionary" ||
        active?.manifestHash !== expectedRevision || active.dictionary?.generation_id !== baseDictionary ||
        revision !== baseRevision || !Number.isSafeInteger(revision + 1) ||
        dictionary.dictionary_version <= active.dictionary.dictionary_version ||
        (journal?.id ?? null) !== operation ||
        (journal && (journal.owner !== clientId || journal.plan.next.manifest_sha256 !== dictionary.manifest_sha256)))
      return;
    committed = true;
    return {...current, active:{...active, dictionary, active_revision:revision + 1}, dictionaryJournal:null};
  });
  return {ok:committed};
}

async function beginClientBuildTrial(clientId, {type, candidate, deadline, expectedActiveRevision, expectedBuildId, expectedRevision, dictionaryOperation}) {
  const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
  const scope = self.registration.scope;
  const others = windows.filter(client => client.id !== clientId && client.url.startsWith(scope));
  if (type === "client-build-owner") return freezeBuildPeers(clientId, others);
  const readiness = await self.reorsgClientBuildState();
  if (readiness.preparing?.owner !== clientId || others.some(client => !readiness.preparing.peers.includes(client.id))) {
    for (const client of others) client.postMessage({type:"client-build-close-window"});
    return {ok:false, reason:"other_client_open"};
  }
  const baseActiveRevision = readiness.active?.active_revision ?? 0;
  if (expectedActiveRevision !== undefined && expectedActiveRevision !== baseActiveRevision)
    return {ok:false, reason:"active_build_changed"};
  const prepared = preparedBuildRecord(readiness);
  const sharedWorker = candidate?.id !== CLIENT_BUILD_ID;
  if (!validBootstrapBuildId(candidate?.id) || !VERSION.test(candidate?.manifestHash) ||
      sharedWorker && (prepared?.id !== candidate.id || prepared.manifestHash !== candidate.manifestHash) ||
      candidate.cacheName !== UPDATE_PREFIX + candidate.manifestHash ||
      !Number.isSafeInteger(deadline) || Date.now() >= deadline)
    return {ok:false, reason:"worker_build_mismatch"};
  const cache = await caches.open(candidate.cacheName);
  const manifest = await cachedManifest(cache, candidate.manifestHash);
  if (manifest?.client_build_id !== candidate.id ||
      (isFixedManifest(manifest) && !hasFixedBuildShell(manifest)))
    return {ok:false, reason:"invalid_candidate_cache"};
  if (sharedWorker) {
    const workerEntry = manifest.files.find(entry => entry.path === "./sw.js" && entry.kind === "service_worker");
    const worker = workerEntry && await verifiedBootEntry(cache, workerEntry);
    const lines = worker && (await worker.text()).split(/\r?\n/);
    if (!isFixedManifest(manifest) || !lines ||
        !lines.includes(`const BUILD_PROTOCOL = ${BUILD_PROTOCOL};`) ||
        !lines.includes(`const BOOTSTRAP_PROTOCOL = ${BOOTSTRAP_PROTOCOL};`))
      return {ok:false, reason:"worker_protocol_incompatible"};
  }
  if (isFixedManifest(manifest) && (!VERSION.test(candidate.dictionary?.manifest_sha256) ||
      !Number.isSafeInteger(candidate.dictionary.dictionary_version) || candidate.dictionary.dictionary_version < 1 ||
      !manifest.supported_dictionary_schema_versions?.includes(candidate.dictionary.dictionary_schema_version)))
    return {ok:false, reason:"invalid_candidate_dictionary"};
  if (isFixedManifest(manifest)) {
    const previous = readiness.active;
    if (!previous || !await caches.has(previous.cacheName)) return {ok:false, reason:"trial_supervisor_unavailable"};
    const previousCache = await caches.open(previous.cacheName);
    const previousManifest = await cachedManifest(previousCache, previous.manifestHash);
    const supervisor = previousManifest?.files.find(file => file.path === "./data/isolated-title-trial.js");
    if (!supervisor || !await bootEntryVerified(previousCache, supervisor))
      return {ok:false, reason:"trial_supervisor_unavailable"};
  }
  for (const entry of manifest.files) {
    if (!await bootEntryVerified(cache, entry)) return {ok:false, reason:"invalid_candidate_cache"};
  }
  const legacy = await activeCache();
  const trialId = crypto.randomUUID();
  const state = await self.reorsgClientBuildState(current => {
    const journal = current.dictionaryJournal;
    const oldDictionary = current.active?.dictionary;
    const nextDictionary = candidate.dictionary;
    const currentVersion = oldDictionary?.dictionary_version;
    if (Date.now() >= deadline || current.pending || current.preparing?.owner !== clientId ||
        sharedWorker && preparedBuildRecord(current)?.manifestHash !== candidate.manifestHash ||
        (current.active?.manifestHash ?? cacheRevision(legacy ?? "")) !== expectedRevision ||
        (current.active?.active_revision ?? 0) !== baseActiveRevision ||
        (currentVersion && isFixedManifest(manifest) &&
          (nextDictionary.dictionary_version < currentVersion ||
            (nextDictionary.dictionary_version === currentVersion &&
              nextDictionary.manifest_sha256 !== oldDictionary.manifest_sha256))) ||
        (journal?.id ?? null) !== dictionaryOperation ||
        (journal && (journal.owner !== clientId || journal.revision !== candidate.manifestHash ||
          journal.plan.next.generation_id !== nextDictionary?.generation_id)))
      return;
    return {...current, pending:{id:trialId, candidate, expiresAt:trialClock() + UPDATE_TRIAL_BOOT_TIMEOUT_MS,
      previous:current.active, previousCache:legacy,
      baseActiveRevision,
      previousBuildId:expectedBuildId, previousRevision:expectedRevision, owner:clientId, bootClient:null}};
  });
  return state.pending?.id === trialId
    ? {ok:true, trialId, expiresAt:state.pending.expiresAt} : {ok:false, reason:"active_build_changed"};
}

async function handleBuildMessage(event) {
  const {type, candidate, deadline} = event.data;
  const clientId = event.source?.id;
  if (!clientId) return {ok:false, reason:"missing_client"};
  if (type === "client-build-trial-progress") {
    const {trialId, buildId, stage} = event.data;
    if (!TRIAL_PROGRESS_STAGES.has(stage)) return {ok:false, reason:"invalid_trial_progress"};
    await self.reorsgClientBuildState(state => {
      const pending = state.pending;
      if (pending?.id !== trialId || pending.bootClient !== clientId || pending.candidate?.id !== buildId ||
          trialClock() >= pending.expiresAt) return;
      return {...state, pending:{...pending, trialStage:stage}};
    });
    return {ok:true};
  }
  if (type === "client-build-status") {
    let state = await self.reorsgClientBuildState();
    const observed = state.pending;
    if (observed && trialClock() >= observed.expiresAt) {
      let peers;
      state = await self.reorsgClientBuildState(current => {
        const pending = current.pending;
        if (!pending || pending.id !== observed.id || trialClock() < pending.expiresAt) return;
        peers = current.preparing?.peers ?? [];
        return interruptedTrial(current, pending, "candidate_startup_timeout");
      });
      if (peers) {
        trialWatchdogs.get(observed.id)?.();
        await notifyBuildPeers(peers, "client-build-reload");
      }
    }
    const trial = state.pending?.bootClient === clientId ? state.pending : null;
    if (trial && trialClock() >= trial.expiresAt) return {ok:false, reason:"candidate_startup_timeout"};
    return {ok:true, active:trial?.candidate ?? state.active, pending:Boolean(trial), trialId:trial?.id,
      baseRevision:trial?.previousRevision};
  }
  if (type === "client-build-scene-cleanup-ready") return retiredSceneCleanupReady(event.data);
  if (type === "client-build-adopt-fixed") return adoptFixedBuild(candidate, clientId, deadline);
  if (type === "client-build-release") {
    await releaseBuildPeers(clientId);
    return {ok:true};
  }
  if (type === "dictionary-update-owner") return reserveDictionaryUpdate(clientId, deadline);
  if (type === "dictionary-update-commit") return commitDictionaryUpdate(clientId, event.data);
  if (type === "client-build-owner" || type === "client-build-begin")
    return beginClientBuildTrial(clientId, event.data);
  return settleClientBuildTrial(clientId, event.data);
}

function trialMessageTransition(current, clientId, message, liveClients = []) {
  const {type, buildId} = message;
  const pending = current.pending;
  if (!pending || pending.id !== message.trialId || pending.candidate?.id !== buildId) return;
  if ((type === "client-build-confirm" && pending.bootClient === clientId ||
       type === "client-build-rollback" && [pending.bootClient, pending.owner].includes(clientId)) &&
      trialClock() >= pending.expiresAt) {
    return {state:interruptedTrial(current, pending, "candidate_startup_timeout"), expired:true};
  }
  if (type === "client-build-confirm" && pending.bootClient === clientId &&
      message.manifestHash === pending.candidate.manifestHash &&
      message.dictionaryGeneration === pending.candidate.dictionary?.generation_id &&
      message.dictionaryHash === (pending.candidate.dictionary?.manifest_sha256 ?? null) &&
      message.baseRevision === pending.previousRevision &&
      (current.active?.manifestHash ?? pending.previousRevision) === pending.previousRevision &&
      (current.active?.active_revision ?? 0) === pending.baseActiveRevision &&
      Number.isSafeInteger(pending.baseActiveRevision + 1) &&
      trialClock() < pending.expiresAt) {
    const peers = current.preparing?.peers;
    return {state:{...current, active:{...pending.candidate, active_revision:pending.baseActiveRevision + 1},
      pending:null, dictionaryJournal:null, preparing:null,
      preparedBuild:current.preparedBuild?.manifestHash === pending.candidate.manifestHash ? null : current.preparedBuild,
      committed:{...current.committed, [buildId]:pending.candidate.manifestHash},
      retired:pinRetiredClients(current.retired, peers, pending.previous?.cacheName ?? pending.previousCache),
      sceneCleanup:queueRetiredSceneCleanup(current, pending, liveClients)}};
  }
  if (type === "client-build-rollback" && [pending.bootClient, pending.owner].includes(clientId)) {
    const diagnostic = /^[a-z0-9_]{1,80}$/.test(message.diagnostic ?? "")
      ? message.diagnostic : "candidate_startup_failed";
    const path = typeof message.path === "string" ? message.path.replace(/^\.\//, "") : "";
    const knownTrialPath = /^(?:assets\/(?:scene|fallback_assets)\/[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,155}\.(?:json|png)|pkg\/reorsg_client_bg\.wasm|game_assets_manifest\.json|static_manifest\.json|index\.html)$/;
    const trialAssetPath = path.length <= 260 &&
      /^assets\/[a-zA-Z0-9_./ ()-]+\.(?:png|jpg|hca|usm|plist|exportjson)$/i.test(path) &&
      path.split("/").every(part => part && !part.startsWith("."));
    return {state:interruptedTrial(current, pending, diagnostic, knownTrialPath.test(path) || trialAssetPath ? path : undefined)};
  }
}

async function settleClientBuildTrial(clientId, message) {
  let outcome;
  const liveClients = message.type === "client-build-confirm"
    ? await self.clients.matchAll({type:"all", includeUncontrolled:true}).catch(() => null) : [];
  await self.reorsgClientBuildState(current => {
    const transition = trialMessageTransition(current, clientId, message, liveClients?.map(client => client.id) ?? null);
    if (!transition) return;
    outcome = {...transition, peers:current.preparing?.peers};
    return transition.state;
  });
  if (!outcome) return {ok:false};
  trialWatchdogs.get(message.trialId)?.();
  if (outcome.peers) await notifyBuildPeers(outcome.peers, "client-build-reload");
  if (outcome.expired && message.type === "client-build-confirm")
    return {ok:false, reason:"candidate_startup_timeout"};
  return {ok:true};
}

function queueRetiredSceneCleanup(current, pending, liveClients) {
  const previous = pending.previous;
  const next = pending.candidate;
  const jobs = current.sceneCleanup ?? {};
  if (!previous?.id || previous.id === next.id ||
      !VERSION.test(previous.manifestHash) || !VERSION.test(next.manifestHash)) return jobs;
  return {...jobs, [previous.manifestHash]:{
    previous:{id:previous.id, manifestHash:previous.manifestHash, cacheName:previous.cacheName},
    successor:{id:next.id, manifestHash:next.manifestHash, cacheName:next.cacheName},
    references:[...new Set([...(liveClients ?? []), ...(current.preparing?.peers ?? []), pending.bootClient, pending.owner].filter(Boolean))],
    referencesIncomplete:liveClients === null,
  }};
}

async function retiredSceneCleanupReady({revision}) {
  const state = await self.reorsgClientBuildState();
  const job = state.sceneCleanup?.[revision];
  if (!job || !state.active || state.pending || state.preparing || state.dictionaryJournal ||
      state.interrupted || state.active.id === job.previous.id ||
      state.active.cacheName === job.previous.cacheName ||
      state.committed?.[job.previous.id] !== job.previous.manifestHash) return {ok:false};
  const prefix = new URL(`builds/${job.previous.id}/`, self.registration.scope).href;
  const previousCaches = [PREFIX + job.previous.manifestHash, UPDATE_PREFIX + job.previous.manifestHash];
  const references = new Set([...job.references, ...Object.entries(state.retired ?? {})
    .filter(([, cache]) => previousCaches.includes(cache)).map(([id]) => id)]);
  const clients = await self.clients.matchAll({type:"all", includeUncontrolled:true});
  const activePrefix = new URL(`builds/${state.active.id}/`, self.registration.scope).href;
  return {ok:!clients.some(client => references.has(client.id) || client.url?.startsWith(prefix) ||
    job.referencesIncomplete && client.type !== "window" && !client.url?.startsWith(activePrefix))};
}
function trialClock() {
  return performance.timeOrigin + performance.now();
}

function interruptedTrial(state, pending, diagnostic, path) {
  return {...state, active:pending.previous, pending:null, preparing:null,
    interrupted:{trialId:pending.id, oldId:pending.previousBuildId, oldHash:pending.previousRevision,
      newId:pending.candidate?.id ?? state.active?.id,
      newHash:pending.candidate?.manifestHash ?? state.active?.manifestHash, diagnostic,
      ...(TRIAL_PROGRESS_STAGES.has(pending.trialStage) ? {stage:pending.trialStage} : {}), ...(path ? {path} : {})}};
}

async function superviseTrial({trialId, expiresAt}) {
  const expired = await new Promise(resolve => {
    let timer;
    const checkDeadline = () => {
      const remaining = expiresAt - trialClock();
      if (remaining <= 0) resolve(true);
      else timer = setTimeout(checkDeadline, Math.ceil(remaining));
    };
    trialWatchdogs.set(trialId, () => {
      clearTimeout(timer);
      resolve(false);
    });
    checkDeadline();
  });
  trialWatchdogs.delete(trialId);
  if (!expired) return;
  let rollback;
  await self.reorsgClientBuildState(state => {
    if (state.pending?.id !== trialId || trialClock() < state.pending.expiresAt) return;
    rollback = {client:state.pending.bootClient ?? state.pending.owner, peers:state.preparing?.peers ?? []};
    return interruptedTrial(state, state.pending, "candidate_startup_timeout");
  });
  if (!rollback) return;
  await notifyBuildPeers(rollback.peers, "client-build-reload");
  const client = await self.clients.get(rollback.client);
  if (client) await client.navigate(self.registration.scope);
}

function pinRetiredClients(retired, peers, cache) {
  return {...retired, ...Object.fromEntries((peers ?? []).map(id => [id, cache]))};
}

async function notifyBuildPeers(peers, type) {
  for (const id of peers) {
    try {
      const client = await self.clients.get(id);
      client?.postMessage({type});
    } catch (error) {
      console.warn("CLIENT_BUILD_PEER_NOTIFICATION_FAILED", error.name);
    }
  }
}

function freezeBuildPeer(client) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(false), 3000);
    function finish(stopped) {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(stopped);
    }
    channel.port1.onmessage = event => finish(event.data?.stopped === true);
    try { client.postMessage({type:"client-build-freeze"}, [channel.port2]); }
    catch { channel.port2.close(); finish(false); }
  });
}

async function freezeBuildPeers(owner, others) {
  const peers = others.map(client => client.id);
  const state = await self.reorsgClientBuildState(current => {
    if (!current.pending && !current.preparing && !current.dictionaryJournal)
      return {...current, preparing:{owner, peers}};
  });
  if (state.preparing?.owner !== owner) return {ok:false, reason:"another_update_active"};
  const results = await Promise.all(others.map(freezeBuildPeer));
  if (results.every(Boolean)) return {ok:true, clientId:owner};
  await releaseBuildPeers(owner);
  await notifyBuildPeers(peers.filter((_id,index) => !results[index]), "client-build-close-window");
  return {ok:false, reason:"other_client_open"};
}

async function releaseBuildPeers(owner) {
  let peers;
  await self.reorsgClientBuildState(state => {
    if (state.pending || state.preparing?.owner !== owner) return;
    peers = state.preparing.peers;
    return {...state, preparing:null};
  });
  if (peers) await notifyBuildPeers(peers, "client-build-reload");
}

async function cacheForClient(event) {
  if (typeof indexedDB === "undefined") return activeCache();
  let state = await self.reorsgClientBuildState();
  if (event.request.mode === "navigate" && !state.pending && state.preparing) {
    if (await self.clients.get(state.preparing.owner)) return false;
    await releaseBuildPeers(state.preparing.owner);
    state = await self.reorsgClientBuildState();
  }
  if (event.request.mode === "navigate" && !state.pending && state.dictionaryJournal &&
      await self.clients.get(state.dictionaryJournal.owner))
    return false;
  if (event.request.mode === "navigate" && event.resultingClientId && state.pending) {
    const observed = state.pending;
    const trialId = new URL(event.request.url).searchParams.get("client_trial");
    const lost = trialClock() < observed.expiresAt && observed.bootClient && (event.replacesClientId === observed.bootClient ||
      !await self.clients.get(observed.bootClient));
    let peers;
    state = await self.reorsgClientBuildState(current => {
      const pending = current.pending;
      if (!pending || pending.id !== observed.id) return;
      const timedOut = trialClock() >= pending.expiresAt;
      if (!timedOut && pending.bootClient !== observed.bootClient) return;
      if (timedOut || lost || !pending.candidate) {
        peers = current.preparing?.peers;
        return interruptedTrial(current, pending, timedOut ? "candidate_startup_timeout" : "candidate_startup_interrupted");
      }
      if (trialId === pending.id && !pending.bootClient &&
          (!event.replacesClientId || event.replacesClientId === pending.owner))
        return {...current, pending:{...pending, bootClient:event.resultingClientId, trialStage:"candidate_navigation"}};
    });
    if (!state.pending) trialWatchdogs.get(observed.id)?.();
    if (peers) await notifyBuildPeers(peers, "client-build-reload");
  }
  if (state.pending) {
    if (state.pending.bootClient === (event.resultingClientId || event.clientId))
      return state.pending.previous?.cacheName ?? state.pending.previousCache;
    if (event.request.mode === "navigate") return false;
    return state.pending.previous?.cacheName ?? state.pending.previousCache;
  }
  if (event.request.mode !== "navigate" && state.retired?.[event.clientId]) return state.retired[event.clientId];
  return state.active?.cacheName ?? activeCache();
}

async function activateDistribution(event) {
  const {version, operationId, deadline, replacement} = event.data;
  if (!Number.isSafeInteger(operationId) || operationId < 1 ||
      !Number.isSafeInteger(deadline) || Date.now() >= deadline) return false;
  const name = PREFIX + version;
  const cache = await caches.open(name);
  const control = await caches.open(CONTROL_CACHE);
  const current = await activeCache();
  if (!await matchesActivation(control, event.data, current) ||
      !await bootCacheVerified(cache, name).catch(() => false)) return false;
  const commit = async () => {
    if (replacement) {
      const windows = await self.clients.matchAll({type:"window",includeUncontrolled:true});
      if (!event.source?.id || windows.some(client => client.id !== event.source.id)) return false;
    }
    if (!await matchesActivation(control, event.data, current) || await activeCache() !== current ||
        Date.now() >= deadline)
      return false;
    await control.put(new URL(ACTIVE_POINTER, self.location), new Response(name));
    return true;
  };
  if (!navigator.locks) return false;
  return navigator.locks.request(STATIC_ACTIVATION_LOCK, {mode:"exclusive"}, commit);
}
async function fetchDistributionFile(request, event) {
  const scope = new URL("./", self.location).href;
  const userZip = request.url.startsWith(scope) &&
    /^__user_zip_worker\/([a-f0-9]{64})\/(user-zip-worker\.js|user-zip-reader\.js|distribution_decoder\.js|distribution_decoder_bg\.wasm)$/
      .exec(request.url.slice(scope.length));
  if (userZip) return request.method === "GET" ? servePackageWorkerFile(userZip[1], userZip[2], true) : Response.error();
  const decoder = request.url.startsWith(scope) &&
    /^__package_worker\/([a-f0-9]{64})\/(package-worker\.js|package-stage\.js|package-extraction\.js|user-zip-worker\.js|user-zip-reader\.js|distribution_decoder\.js|distribution_decoder_bg\.wasm)$/
      .exec(request.url.slice(scope.length));
  if (decoder) return request.method === "GET" ? servePackageWorkerFile(decoder[1], decoder[2]) : Response.error();
  const installer = request.url.startsWith(scope) &&
    /^__bootstrap_install\/([a-f0-9]{64})\//.exec(request.url.slice(scope.length));
  if (installer) return serveBootstrapInstallFile(event.clientId, installer[1], request);
  const probe = request.url.startsWith(scope) &&
    /^__build_probe\/([a-f0-9]{64})\/frame\.html$/.exec(request.url.slice(scope.length));
  if (probe) return request.mode === "navigate" ? buildSaveProbeFrame(probe[1]) : Response.error();
  const titleTrial = request.url.startsWith(scope) &&
    /^__build_probe\/([a-f0-9]{64})\/title\.html$/.exec(request.url.slice(scope.length));
  if (titleTrial) return request.mode === "navigate" ? buildTitleTrialFrame(titleTrial[1]) : Response.error();
  if (request.headers.get("X-ReORSG-Dictionary-Release") === "1") {
    const relative = request.url.slice(new URL("./", self.location).href.length);
    const permitted = /^(?:asset_dictionary_manifest\.json|dictionaries\/[1-9][0-9]*\/(?:asset_dictionary_manifest\.json|(?:css|exportjson|hca|html|jpg|js|json|otf|plist|png|ttc|ttf|usm)\/assets_dict\.json|packages\/(?:css|exportjson|hca|html|jpg|js|json|otf|plist|png|ttc|ttf|usm)\.zip))$/;
    if (!request.url.startsWith(new URL("./", self.location).href) || !permitted.test(relative)) return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  if (request.headers.get("X-ReORSG-Update-Policy") === "1") {
    if (request.url !== new URL("./config.cfg", self.location).href) return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  if (request.headers.get("X-ReORSG-Update-Manifest") === "1") {
    const fixedPath = request.url.startsWith(scope) && /^builds\/[1-9][0-9]{0,14}\/static_manifest\.json$/
      .test(request.url.slice(scope.length));
    if (request.method !== "GET" || (request.url !== manifestUrl().href && !fixedPath)) return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  const revisionHeader = request.headers.get("X-ReORSG-Update-Revision");
  if (revisionHeader != null) {
    if (!VERSION.test(revisionHeader) || !await allowedCandidateUrl(request.url, revisionHeader))
      return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  if (request.headers.get("X-ReORSG-Redownload") === "1") {
    if (!request.url.startsWith(scope)) return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  const requested = new URL(request.url);
  if (request.mode === "navigate" && requested.pathname === new URL("client.html", scope).pathname)
    return Response.redirect(scope, 302);
  if (requested.href.startsWith(scope) && !requested.searchParams.has("client_trial")) {
    const local = requested.pathname.slice(new URL(scope).pathname.length);
    const bootstrapPath = local || "index.html";
    const fileHash = [BOOTSTRAP_STYLE, "bootstrap.js"].includes(bootstrapPath)
      ? requested.searchParams.get("bootstrap_sha256") : null;
    if (fileHash !== null && !VERSION.test(fileHash)) return Response.error();
    const navigation = request.mode === "navigate";
    const confirmed = await readActiveBootstrapFile(bootstrapPath, navigation, fileHash).catch(error => {
      console.warn("ACTIVE_BOOTSTRAP_UNAVAILABLE", error.name);
      return null;
    });
    const recovery = confirmed ?? await readBootstrapFile(bootstrapPath, {navigation, onlineRepair:true, fileHash});
    if (recovery && fileHash)
      return new Response(recovery.body, {headers:{
        "Content-Type":bootstrapPath === BOOTSTRAP_STYLE ? "text/css" : "text/javascript",
      }});
    if (recovery && (local !== "manifest.webmanifest" || request.mode !== "navigate")) return recovery;
    if (fileHash || bootstrapPath === BOOTSTRAP_STYLE) return Response.error();
  }
  const name = await cacheForClient(event);
  if (name === false)
    return new Response("Clientを更新中です。更新が終わってから開き直してください。", {
      status:503, headers:{"Content-Type":"text/plain; charset=utf-8"},
    });
  const prefix = new URL("builds/", scope).pathname;
  const fixed = requested.href.startsWith(scope) && requested.pathname.startsWith(prefix) &&
    /^([1-9][0-9]{0,14})\/(.*)$/.exec(requested.pathname.slice(prefix.length));
  if (!name) return fixed ? Response.error() : fetch(request);
  const revision = name.startsWith(UPDATE_PREFIX) ? name.slice(UPDATE_PREFIX.length) : cacheRevision(name);
  if (revision === null) return Response.error();
  let cacheOpenError;
  const cache = await caches.open(name).catch(error => {
    cacheOpenError = error;
    return null;
  });
  const url = new URL(request.url);
  if (request.mode === "navigate") url.searchParams.delete("client_trial");
  if (url.pathname.endsWith("/")) url.pathname += "index.html";
  const manifestLocation = manifestUrl();
  const cached = cache ? await readCachedManifest(cache, revision) : null;
  let verifiedManifest = cached;
  if (!verifiedManifest && fixed) {
    verifiedManifest = await readFixedManifest({id:Number(fixed[1]), manifestHash:revision});
  } else if (!verifiedManifest && requested.href.startsWith(scope) && typeof indexedDB !== "undefined") {
    const {active} = await self.reorsgClientBuildState();
    if (active?.cacheName === name && active.manifestHash === revision)
      verifiedManifest = await readFixedManifest(active);
  }
  const manifest = verifiedManifest?.manifest;
  if (cacheOpenError && !fixed && !isFixedManifest(manifest)) throw cacheOpenError;
  const openClient = fixed && request.mode === "navigate" && !requested.search &&
    (fixed[2] === "" || fixed[2] === "index.html");
  if (fixed) {
    if ((openClient && !cache) || !isFixedManifest(manifest) || manifest.client_build_id !== Number(fixed[1])) {
      if (openClient) {
        const {active} = await self.reorsgClientBuildState();
        if (active?.id === Number(fixed[1]) && active.cacheName === name)
          return Response.redirect(new URL("./?repair=build", scope).href, 302);
      }
      return Response.error();
    }
    if (fixed[2] === "manifest.webmanifest") return Response.redirect(new URL(fixed[2], scope).href, 302);
    const logical = new URL(fixed[2] || "index.html", scope);
    if (!logical.href.startsWith(scope)) return Response.error();
    url.pathname = logical.pathname;
  }
  if (url.pathname === manifestLocation.pathname)
    return !url.search && verifiedManifest ? verifiedManifest.response : Response.error();
  const managed = manifest?.files.find(entry => {
    const expected = new URL(entry.path, manifestLocation);
    return expected.origin === url.origin && expected.pathname === url.pathname;
  });
  if (fixed && !managed)
    return openClient ? Response.redirect(new URL("./?repair=build", scope).href, 302) : Response.error();
  const verifyManaged = managed && isFixedManifest(manifest);
  const saved = cache && await cache.match(url.href).catch(error => {
    if (!verifyManaged || url.search) throw error;
    return null;
  });
  if (saved) {
    if (!verifyManaged) return saved;
    const verified = await verifiedCachedBootResponse(saved, managed);
    if (verified) return verified;
  }
  if (!manifest) return Response.error();
  if (verifyManaged && !url.search) {
    const restored = await restoreFixedEntry(cache, manifest.client_build_id, managed, false);
    if (restored) return restored;
    if (openClient) return Response.redirect(new URL("./?repair=build", scope).href, 302);
  }
  // An absent Active file must not come from a newer deployment.
  return fixed || managed || name.startsWith(UPDATE_PREFIX) ? Response.error() : fetch(request);
}

async function buildSaveProbeFrame(revision) {
  const name = UPDATE_PREFIX + revision;
  if (!await caches.has(name)) return Response.error();
  const cache = await caches.open(name);
  const manifest = await cachedManifest(cache, revision);
  if (!manifest) return Response.error();
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><meta charset="utf-8"><title>Save compatibility check</title>
<script nonce="${nonce}">
addEventListener("message", async function receive(event) {
  if (event.source !== parent || event.ports.length !== 1) return;
  removeEventListener("message", receive);
  const result = event.ports[0];
  if (self.origin !== "null") {
    result.postMessage({ok:false, diagnostic:"save_probe_origin_invalid"});
    return;
  }
  const {runner, ...input} = event.data;
  const program = URL.createObjectURL(new Blob([runner], {type:"text/javascript"}));
  try {
    const {probeSavedData} = await import(program);
    result.postMessage(await probeSavedData(input));
  } catch {
    result.postMessage({ok:false, diagnostic:"save_probe_runner_failed"});
  } finally {
    URL.revokeObjectURL(program);
    result.close();
  }
});
if (self.origin === "null") parent.postMessage({type:"isolated-save-probe-ready"}, "*");
</script>`, {headers:{
    "Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":`sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}' blob: 'wasm-unsafe-eval'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    "Cache-Control":"no-store",
  }});
}

async function buildTitleTrialFrame(revision) {
  const {pending} = await self.reorsgClientBuildState();
  if (!pending?.bootClient || pending.candidate.manifestHash !== revision || trialClock() >= pending.expiresAt)
    return Response.error();
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><meta charset="utf-8"><title>Client Build 試験起動</title>
<canvas id="scene" width="640" height="360"></canvas><p id="error" hidden></p><p id="loading" hidden></p>
<script nonce="${nonce}">
addEventListener("message", async function receive(event) {
  if (event.source !== parent || event.ports.length !== 2 || self.origin !== "null") return;
  removeEventListener("message", receive);
  const [result, assets] = event.ports;
  const urls = [];
  let diagnostic = "candidate_trial_module_graph_failed";
  const progress = stage => { if (event.data.reportProgress === true) result.postMessage({type:"trial_progress", stage}); };
  try {
    progress("candidate_frame_module_graph");
    const imports = Object.create(null);
    for (const [name, code] of event.data.modules) {
      const url = URL.createObjectURL(new Blob([code], {type:"text/javascript"}));
      imports[name] = url;
      urls.push(url);
    }
    const map = document.createElement("script");
    map.type = "importmap";
    map.nonce = "${nonce}";
    map.textContent = JSON.stringify({imports});
    document.head.append(map);
    diagnostic = "candidate_trial_wasm_module_failed";
    progress("candidate_frame_wasm_import");
    const wasm = await import("reorsg-trial/pkg/reorsg_client.js");
    diagnostic = "candidate_trial_wasm_initialize_failed";
    progress("candidate_frame_wasm_initialize");
    await wasm.default({module_or_path:event.data.wasm});
    diagnostic = "candidate_trial_renderer_module_failed";
    progress("candidate_frame_renderer_import");
    const {renderTrialTitle} = await import("reorsg-trial/scene/trial-scene-renderer.js");
    diagnostic = "candidate_title_render_failed";
    progress("candidate_frame_title_render");
    await renderTrialTitle(wasm, event.data, assets);
    result.postMessage({ok:true});
  } catch (error) {
    result.postMessage({ok:false,
      diagnostic:["candidate_title_asset_missing","candidate_scene_index_invalid",
        "candidate_title_renderer_initialize_failed","candidate_title_scene_prepare_failed",
        "animation_atlas_invalid","animation_plist_invalid","animation_particle_invalid",
        "animation_dependency_missing","animation_dependency_ambiguous","animation_dependency_invalid"].includes(error?.diagnostic)
        ? error.diagnostic : diagnostic,
      path:typeof error?.path === "string" ? error.path : undefined});
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
    assets.close();
    result.close();
  }
});
if (self.origin === "null") parent.postMessage({type:"isolated-title-trial-ready"}, "*");
</script>`, {headers:{
    "Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":`sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}' blob: 'wasm-unsafe-eval'; img-src blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
    "Cache-Control":"no-store",
  }});
}

async function allowedCandidateUrl(url, revision) {
  const name = UPDATE_PREFIX + revision;
  if (!await caches.has(name)) return false;
  if (candidatePolicy?.revision !== revision) {
    const cache = await caches.open(name);
    const manifest = await cachedManifest(cache, revision);
    if (!manifest) return false;
    const fixedRoot = isFixedManifest(manifest) && Number.isSafeInteger(manifest.client_build_id) &&
      manifest.client_build_id > 0 ? new URL(`builds/${manifest.client_build_id}/`, self.registration.scope) : null;
    const entries = [...manifest.files.filter(entry => !entry.package),
      ...(manifest.packages ?? []).map(entry => ({path:"./" + entry.path}))];
    candidatePolicy = {revision, cache, urls:entryUrls(entries, "./", fixedRoot ?? manifestUrl()), managed:null,
      inventory:manifest.files.find(entry => entry.path === "./" + GAME_ASSETS_MANIFEST)};
  }
  const policy = candidatePolicy;
  if (policy.urls.has(url)) return true;
  if (!policy.managed) policy.managed = await managedCandidateUrls(policy.cache, policy.inventory);
  return policy.managed?.has(url) === true;
}

function entryUrls(files, prefix = "./", base = manifestUrl()) {
  const urls = new Set();
  for (const entry of files) {
    if (typeof entry?.path !== "string" || !entry.path.startsWith(prefix) ||
        entry.path.slice(2).split("/").some(part => !part || part === "." || part === "..") ||
        /[\\%?#:\u0000-\u001f]/.test(entry.path)) continue;
    const url = new URL(entry.path, base);
    if (url.origin === base.origin) urls.add(url.href);
  }
  return urls;
}

async function managedCandidateUrls(cache, inventory) {
  if (!inventory) return null;
  const response = await cache.match(new URL("./" + GAME_ASSETS_MANIFEST, manifestUrl()));
  if (!response) return null;
  const bytes = await response.arrayBuffer();
  if (!await matchesDistributionBytes(bytes, inventory)) return null;
  try {
    const files = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes)).files;
    return Array.isArray(files) ? entryUrls(files, "./assets/") : null;
  } catch {
    return null;
  }
}

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetchDistributionFile(event.request, event));
});
