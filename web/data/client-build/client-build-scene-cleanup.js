import {assetPolicy, digest, opfsDirectory, readOpfsFileIfPresent} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {requestBuildWorker} from "../distribution/distribution-worker.js";
import {staticInventory, verifiedBytes, verifyCachedStaticFile} from "../distribution/distribution-files.js";
import {buildCandidatePrefix, revisionPattern, staticPrefix, staticManifestPath} from "../distribution/distribution-cache-names.js";
import {buildStorageParts} from "./client-build-storage.js";
import {SCENE_INDEX} from "../distribution/distribution-plan.js";

const RETRY_INTERVAL_MS = 30_000;
const SCENE_PATH = /^assets\/scene\/(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*\.json$/;
const ASSET_PATH = /^assets\/[a-zA-Z0-9_./ ()-]+\.(?:png|jpg|hca|usm|plist|exportjson)$/i;
const decoder = new TextDecoder("utf-8", {fatal:true});
let cleanupTimer;
let cleanupRequest;
let cleanupWork;
let reconciledRevision;
const unreadableInventories = new Set();

function validBuild(build) {
  return Number.isSafeInteger(build?.id) && build.id > 0 &&
    revisionPattern.test(build.manifestHash) &&
    [buildCandidatePrefix + build.manifestHash, staticPrefix + build.manifestHash].includes(build.cacheName);
}

function generationCaches(build) {
  return [buildCandidatePrefix + build.manifestHash, staticPrefix + build.manifestHash];
}

function sceneDefinitionPath(path) {
  return typeof path === "string" && path !== SCENE_INDEX && SCENE_PATH.test(path);
}

function eligibleDependency(entry) {
  return ["fallback_asset", "repository_data", "static_resource"].includes(entry.kind) &&
    ASSET_PATH.test(entry.path) && entry.path.split("/").every(part => part && !part.startsWith("."));
}

async function readInventory(build, scope, recorded = false) {
  if (!validBuild(build)) throw new Error("Invalid retired Client Build");
  const cache = await caches.has(build.cacheName) ? await caches.open(build.cacheName) : null;
  const file = await readOpfsFileIfPresent(buildStorageParts(build.id, staticManifestPath));
  let inventory;
  let diagnostic = "missing_saved_manifest";
  if (file) {
    const limit = assetPolicy("jsonByteLimit");
    if (limit.ok && file.size <= limit.value) {
      const bytes = await file.arrayBuffer();
      if (await digest(bytes) === build.manifestHash) {
        const parsed = assetPolicy("staticDistributionInventory", decoder.decode(bytes), build.manifestHash, recorded);
        if (parsed.ok)
          inventory = {...parsed.value, files:new Map(parsed.value.files.map(entry => [entry.path, entry]))};
        else diagnostic = parsed.error;
      } else diagnostic = "raw_manifest_hash_mismatch";
    } else diagnostic = "json_size_limit_exceeded";
  }
  if (!inventory && cache) inventory = await staticInventory(cache, build.manifestHash, scope, {recorded});
  if (inventory?.buildId !== build.id) throw Object.assign(new Error("Retired Build manifest identity mismatch"), {
    path:staticManifestPath, diagnostic:inventory ? "retired_build_manifest_identity_mismatch" : diagnostic,
  });
  return {...inventory, cache, build};
}

async function sceneReferences(inventory, entry, scope) {
  const path = entry.path;
  const file = await readOpfsFileIfPresent(buildStorageParts(inventory.build.id, path));
  let result = file ? await verifiedBytes(file, entry, "scene") : null;
  if (!result?.ok && inventory.cache)
    result = await verifyCachedStaticFile(inventory.cache, new URL("./" + path, scope), entry, "scene");
  if (!result?.ok) return null;
  const name = path.slice("assets/scene/".length, -".json".length);
  const parsed = assetPolicy("initialSceneResourceReferences", decoder.decode(result.value), name);
  if (!parsed.ok) return null;
  return parsed.value.files.map(path => path.replace(/^\.\//, ""));
}

async function planCleanup(old, next, scope, signal) {
  const scenes = [...old.files.values()].filter(entry => entry.kind === "scene_json" && sceneDefinitionPath(entry.path));
  const removed = scenes.filter(entry => !next.files.has(entry.path));
  const paths = removed.map(entry => entry.path);
  if (!removed.length) return paths;
  const candidatePaths = [...old.files.values()].filter(entry =>
    eligibleDependency(entry) && !next.files.has(entry.path)).map(entry => entry.path);
  if (!candidatePaths.length) return paths;
  // The verified distribution manifest rejects case-insensitive path collisions.
  const keyOf = paths => paths.map(path => path.toLowerCase());
  const nextPaths = [...next.files.keys()].filter(path => path.startsWith("assets/"));
  const nextKeys = new Set(keyOf(nextPaths));
  const candidates = new Map(keyOf(candidatePaths).map((key, index) => [key, candidatePaths[index]]));
  for (const key of nextKeys) candidates.delete(key);
  if (!candidates.size) return paths;
  const exclusivelyRemoved = new Set();
  const retained = new Set();
  for (const scene of scenes) {
    signal?.throwIfAborted();
    const references = await sceneReferences(old, scene, scope);
    if (!references) {
      // A damaged retired definition cannot establish exclusive dependency ownership.
      reportError("RETIRED_SCENE_DEPENDENCIES_UNRESOLVED", {
        component:"distribution", operation:"cleanup_retired_scenes",
        detail:{path:scene.path, stage:"plan_retired_scene_dependencies"},
      });
      return paths;
    }
    const destination = next.files.has(scene.path) ? retained : exclusivelyRemoved;
    for (const key of keyOf(references.filter(path => path.startsWith("assets/")))) {
      if (candidates.has(key)) destination.add(candidates.get(key));
    }
  }
  return [...paths, ...[...exclusivelyRemoved].filter(path => !retained.has(path))];
}

async function removeStoredPath(build, path, scope, retired = false) {
  // Paths are confined to the identified Build's storage.
  const parts = buildStorageParts(build.id, path);
  try {
    const directory = await opfsDirectory(parts.slice(0, -1));
    await directory.removeEntry(parts.at(-1));
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  for (const name of retired ? generationCaches(build) : [build.cacheName]) {
    if (!await caches.has(name)) continue;
    const cache = await caches.open(name);
    await cache.delete(new URL("./" + path, scope));
  }
}

async function collectStoredScenes(directory, prefix, paths, signal) {
  for await (const [name, handle] of directory.entries()) {
    signal?.throwIfAborted();
    const path = prefix + name;
    if (handle.kind === "directory") await collectStoredScenes(handle, path + "/", paths, signal);
    else if (sceneDefinitionPath(path)) paths.add(path);
  }
}

async function storedScenePaths(build, scope, signal, retired = false) {
  const paths = new Set();
  try {
    const directory = await opfsDirectory(buildStorageParts(build.id, "assets/scene"));
    await collectStoredScenes(directory, "assets/scene/", paths, signal);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  for (const name of retired ? generationCaches(build) : [build.cacheName]) {
    if (!await caches.has(name)) continue;
    const cache = await caches.open(name);
    const base = new URL("./", scope).href;
    for (const request of await cache.keys()) {
      signal?.throwIfAborted();
      if (!request.url.startsWith(base)) continue;
      const path = request.url.slice(base.length);
      if (sceneDefinitionPath(path)) paths.add(path);
    }
  }
  return paths;
}

export async function pruneUnlistedScenes(build, files, scope, signal) {
  const listed = new Set(files.map(entry => entry.path));
  for (const path of await storedScenePaths(build, scope, signal)) {
    signal?.throwIfAborted();
    if (!listed.has(path)) await removeStoredPath(build, path, scope);
  }
}

async function ready(revision, signal) {
  const result = await requestBuildWorker("client-build-scene-cleanup-ready", {revision}, undefined, signal);
  signal.throwIfAborted();
  return result?.ok === true;
}

async function updateJob(revision, job, paths) {
  await reorsgClientBuildState(state => {
    const current = state.sceneCleanup?.[revision];
    if (!current || current.previous.id !== job.previous.id ||
        current.successor.manifestHash !== job.successor.manifestHash) return;
    const jobs = {...state.sceneCleanup};
    if (paths.length) jobs[revision] = {...current, paths};
    else delete jobs[revision];
    return {...state, sceneCleanup:jobs};
  });
}

async function reconcilePreviousBuilds(state, active, scope, signal) {
  const jobs = {};
  const {id:activeId, manifestHash:activeHash, cacheName:activeCache} = active.build;
  for (const [idText, manifestHash] of Object.entries(state.committed ?? {})) {
    signal?.throwIfAborted();
    const id = Number(idText);
    if (id === activeId || state.sceneCleanup?.[manifestHash] || unreadableInventories.has(manifestHash)) continue;
    const previous = {id, manifestHash, cacheName:buildCandidatePrefix + manifestHash};
    if (!validBuild(previous)) continue;
    if (!await caches.has(previous.cacheName) && await caches.has(staticPrefix + manifestHash))
      previous.cacheName = staticPrefix + manifestHash;
    try {
      const paths = await storedScenePaths(previous, scope, signal, true);
      if (!paths.size) continue;
      const old = await readInventory(previous, scope, true);
      if (![...paths].some(path => !old.files.has(path) || !active.files.has(path))) continue;
      jobs[manifestHash] = {previous, successor:{id:activeId, manifestHash:activeHash, cacheName:activeCache},
        references:[], referencesIncomplete:true};
    } catch (exception) {
      signal?.throwIfAborted();
      reportUnreadableInventory(previous, exception, "reconcile_retired_scenes");
    }
  }
  if (Object.keys(jobs).length) await reorsgClientBuildState(current => ({
    ...current, sceneCleanup:{...jobs, ...current.sceneCleanup},
  }));
}

function reportUnreadableInventory(build, exception, operation) {
  if (unreadableInventories.has(build.manifestHash)) return;
  unreadableInventories.add(build.manifestHash);
  reportError("RETIRED_SCENE_CLEANUP_FAILED", {
    component:"distribution", operation, exception,
    detail:{stage:"read_retired_scene_inventory", path:exception.path ?? staticManifestPath,
      diagnostic:exception.diagnostic ?? exception.reason, actual_build_id:build.id, expected_sha256:build.manifestHash},
  });
}

async function cleanupRetiredScenes(signal) {
  return withLocks(["reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    signal.throwIfAborted();
    const state = await reorsgClientBuildState();
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return true;
    if (state.pending || state.preparing || state.dictionaryJournal || state.interrupted) return true;
    if (state.active) {
      if (unreadableInventories.has(state.active.manifestHash)) return false;
      let active;
      try { active = await readInventory(state.active, scope); }
      catch (exception) {
        reportUnreadableInventory(state.active, exception, "cleanup_active_scene_inventory");
        return false;
      }
      await pruneUnlistedScenes(state.active, [...active.files.values()], scope, signal);
      if (reconciledRevision !== active.build.manifestHash) {
        await reconcilePreviousBuilds(state, active, scope, signal);
        signal.throwIfAborted();
        reconciledRevision = active.build.manifestHash;
      }
    }
    const jobs = Object.entries((await reorsgClientBuildState()).sceneCleanup ?? {});
    for (const [revision, job] of jobs) {
      signal.throwIfAborted();
      if (!validBuild(job.previous) || !validBuild(job.successor) || revision !== job.previous.manifestHash)
        throw new Error("Invalid retired Scene cleanup record");
      if (unreadableInventories.has(revision) || unreadableInventories.has(job.successor.manifestHash) || !await ready(revision, signal)) continue;
      signal.throwIfAborted();
      let old, next;
      try {
        old = await readInventory(job.previous, scope, true);
      } catch (exception) {
        reportUnreadableInventory(job.previous, exception, "cleanup_retired_scenes");
        continue;
      }
      try { next = await readInventory(job.successor, scope, true); }
      catch (exception) {
        reportUnreadableInventory(job.successor, exception, "cleanup_retired_scenes");
        continue;
      }
      const planned = job.paths ?? await planCleanup(old, next, scope, signal);
      if (!Array.isArray(planned) || planned.some(path => {
        const entry = old.files.get(path);
        if (!entry) return !sceneDefinitionPath(path);
        return next.files.has(path) ||
          !(entry.kind === "scene_json" && sceneDefinitionPath(path) || eligibleDependency(entry));
      })) throw new Error("Invalid retired Scene cleanup paths");
      const unlisted = [...await storedScenePaths(job.previous, scope, signal, true)]
        .filter(path => !old.files.has(path));
      const paths = [...new Set([...planned, ...unlisted])];
      // Record the plan before deletion so a crash cannot lose reference information.
      await updateJob(revision, job, paths);
      for (const [index, path] of paths.entries()) {
        signal.throwIfAborted();
        if (!await ready(revision, signal)) break;
        signal.throwIfAborted();
        await removeStoredPath(job.previous, path, scope, true);
        await updateJob(revision, job, paths.slice(index + 1));
      }
    }
    return Boolean(state.active && reconciledRevision !== state.active.manifestHash) ||
      Object.entries((await reorsgClientBuildState()).sceneCleanup ?? {}).some(([revision, job]) =>
        !unreadableInventories.has(revision) && !unreadableInventories.has(job.successor.manifestHash));
  }, {signal});
}

export function pauseRetiredSceneCleanup() {
  clearTimeout(cleanupTimer);
  cleanupTimer = undefined;
  cleanupRequest?.abort();
  return cleanupWork?.catch(() => {});
}

export function scheduleRetiredSceneCleanup(canRun) {
  if (cleanupTimer !== undefined || cleanupWork) return;
  const controller = new AbortController();
  cleanupRequest = controller;
  const retry = async () => {
    cleanupTimer = undefined;
    if (controller.signal.aborted) return;
    if (!canRun()) {
      cleanupTimer = setTimeout(retry, RETRY_INTERVAL_MS);
      return;
    }
    let pending = true;
    cleanupWork = cleanupRetiredScenes(controller.signal);
    try { pending = await cleanupWork; }
    catch (exception) {
      pending = true;
      if (!controller.signal.aborted && exception.supportCode !== "STORAGE_BUSY") reportError("RETIRED_SCENE_CLEANUP_FAILED", {
        component:"distribution", operation:"cleanup_retired_scenes", exception,
        detail:{path:exception.assetPath, stage:"cleanup_retired_scenes"},
      });
    } finally {
      cleanupWork = undefined;
    }
    if (pending && !controller.signal.aborted) cleanupTimer = setTimeout(retry, RETRY_INTERVAL_MS);
  };
  cleanupTimer = setTimeout(retry, RETRY_INTERVAL_MS);
}
