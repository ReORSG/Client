import {assetPolicy, digest, opfsDirectory, readOpfsFileIfPresent} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {withLocks} from "../storage/offline-store.js";
import {requestBuildWorker} from "../distribution/distribution-worker.js";
import {staticInventory, verifiedBytes, verifyCachedStaticFile} from "../distribution/distribution-files.js";
import {buildCandidatePrefix, revisionPattern, staticPrefix, staticManifestPath} from "../distribution/distribution-cache-names.js";
import {buildStorageParts} from "./client-build-storage.js";

const RETRY_INTERVAL_MS = 30_000;
const SCENE_PATH = /^assets\/scene\/(?:[a-z0-9_]+\/)*[a-z][a-z0-9_]*\.json$/;
const ASSET_PATH = /^assets\/[a-zA-Z0-9_./ ()-]+\.(?:png|jpg|hca|usm|plist|exportjson)$/i;
const decoder = new TextDecoder("utf-8", {fatal:true});
let cleanupRunning = false;

function validBuild(build) {
  return Number.isSafeInteger(build?.id) && build.id > 0 &&
    revisionPattern.test(build.manifestHash) &&
    [buildCandidatePrefix + build.manifestHash, staticPrefix + build.manifestHash].includes(build.cacheName);
}

function eligibleDependency(entry) {
  return ["fallback_asset", "repository_data", "static_resource"].includes(entry.kind) &&
    ASSET_PATH.test(entry.path) && entry.path.split("/").every(part => part && !part.startsWith("."));
}

async function readInventory(build, scope) {
  if (!validBuild(build)) throw new Error("Invalid retired Client Build");
  const cache = await caches.has(build.cacheName) ? await caches.open(build.cacheName) : null;
  const file = await readOpfsFileIfPresent(buildStorageParts(build.id, staticManifestPath));
  let inventory;
  if (file) {
    const limit = assetPolicy("jsonByteLimit");
    if (limit.ok && file.size <= limit.value) {
      const bytes = await file.arrayBuffer();
      if (await digest(bytes) === build.manifestHash) {
        const parsed = assetPolicy("staticDistributionInventory", decoder.decode(bytes), build.manifestHash);
        if (parsed.ok)
          inventory = {...parsed.value, files:new Map(parsed.value.files.map(entry => [entry.path, entry]))};
      }
    }
  }
  if (!inventory && cache) inventory = await staticInventory(cache, build.manifestHash, scope);
  if (inventory?.buildId !== build.id) throw new Error("Retired Build manifest identity mismatch");
  return {...inventory, cache, build};
}

async function sceneReferences(inventory, entry, scope) {
  const path = entry.path;
  const file = await readOpfsFileIfPresent(buildStorageParts(inventory.build.id, path));
  let result = file ? await verifiedBytes(file, entry, "scene") : null;
  if (!result?.ok && inventory.cache)
    result = await verifyCachedStaticFile(inventory.cache, new URL("./" + path, scope), entry, "scene");
  if (!result?.ok) throw Object.assign(new Error("Retired Scene definition is unavailable"), {assetPath:path});
  const name = path.slice("assets/scene/".length, -".json".length);
  const parsed = assetPolicy("initialSceneResourceReferences", decoder.decode(result.value), name);
  if (!parsed.ok) throw Object.assign(new Error(parsed.error), {assetPath:path});
  return parsed.value.files.map(path => path.replace(/^\.\//, ""));
}

async function planCleanup(old, next, scope) {
  const scenes = [...old.files.values()].filter(entry => entry.kind === "scene_json" && SCENE_PATH.test(entry.path));
  const removed = scenes.filter(entry => !next.files.has(entry.path));
  if (!removed.length) return [];
  const paths = removed.map(entry => entry.path);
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
    const references = await sceneReferences(old, scene, scope);
    const destination = next.files.has(scene.path) ? retained : exclusivelyRemoved;
    for (const key of keyOf(references.filter(path => path.startsWith("assets/")))) {
      if (candidates.has(key)) destination.add(candidates.get(key));
    }
  }
  return [...paths, ...[...exclusivelyRemoved].filter(path => !retained.has(path))];
}

async function removeStoredPath(build, path, scope) {
  // The durable plan contains only paths from the verified old Build inventory.
  const parts = buildStorageParts(build.id, path);
  try {
    const directory = await opfsDirectory(parts.slice(0, -1));
    await directory.removeEntry(parts.at(-1));
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  if (await caches.has(build.cacheName)) {
    const cache = await caches.open(build.cacheName);
    await cache.delete(new URL("./" + path, scope));
  }
}

async function ready(revision) {
  return (await requestBuildWorker("client-build-scene-cleanup-ready", {revision}))?.ok === true;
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

async function cleanupRetiredScenes() {
  return withLocks(["reorsg-client-build-check"], async () => {
    const state = await reorsgClientBuildState();
    const jobs = Object.entries(state.sceneCleanup ?? {});
    if (!jobs.length) return false;
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return true;
    for (const [revision, job] of jobs) {
      if (!validBuild(job.previous) || !validBuild(job.successor) || revision !== job.previous.manifestHash)
        throw new Error("Invalid retired Scene cleanup record");
      if (!await ready(revision)) continue;
      const old = await readInventory(job.previous, scope);
      const next = await readInventory(job.successor, scope);
      const paths = job.paths ?? await planCleanup(old, next, scope);
      if (!Array.isArray(paths) || paths.some(path => {
        const entry = old.files.get(path);
        return !entry || next.files.has(path) ||
          !(entry.kind === "scene_json" && SCENE_PATH.test(path) || eligibleDependency(entry));
      })) throw new Error("Invalid retired Scene cleanup paths");
      // Record the plan before deletion so a crash cannot lose reference information.
      await updateJob(revision, job, paths);
      for (const [index, path] of paths.entries()) {
        if (!await ready(revision)) break;
        await removeStoredPath(job.previous, path, scope);
        await updateJob(revision, job, paths.slice(index + 1));
      }
    }
    return Object.keys((await reorsgClientBuildState()).sceneCleanup ?? {}).length !== 0;
  });
}

export function scheduleRetiredSceneCleanup() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  const retry = async () => {
    let pending = true;
    try { pending = await cleanupRetiredScenes(); }
    catch (exception) {
      pending = exception.supportCode === "STORAGE_BUSY";
      if (!pending) reportError("RETIRED_SCENE_CLEANUP_FAILED", {
        component:"distribution", operation:"cleanup_retired_scenes", exception,
        detail:{path:exception.assetPath, stage:"cleanup_retired_scenes"},
      });
    }
    if (pending) setTimeout(retry, RETRY_INTERVAL_MS);
    else cleanupRunning = false;
  };
  setTimeout(retry, RETRY_INTERVAL_MS);
}
