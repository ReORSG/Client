import {digest, opfsDirectory, readOpfsFile, readOpfsFileIfPresent} from "../../../shared/io.js";
import {buildCandidatePrefix, revisionPattern, staticManifestPath} from "../../cache/distribution-cache-names.js";
import "../../../build-state.js";

let selectedBuild = null;

export function selectClientBuild(build) { selectedBuild = build; }
export function selectedClientBuild() { return selectedBuild; }

export function matchesClientBuild(current, build) {
  return current != null && build != null && current.id === build.id && current.manifestHash === build.manifestHash &&
    current.cacheName === build.cacheName && current.active_revision === build.active_revision &&
    current.gameAssetsHash === build.gameAssetsHash &&
    current.dictionary?.dictionary_version === build.dictionary?.dictionary_version &&
    current.dictionary?.generation_id === build.dictionary?.generation_id &&
    current.dictionary?.manifest_sha256 === build.dictionary?.manifest_sha256;
}

export async function isActiveBuildWritable(build) {
  if (!matchesClientBuild(selectedBuild, build)) return false;
  const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
  return matchesClientBuild(selectedBuild, build) && matchesClientBuild(active, build) &&
    !pending && !preparing && !dictionaryJournal;
}

export function buildStorageParts(id, path) {
  const parts = path.split("/");
  return parts[0] === "assets" ? ["assets", ".versions", String(id), ...parts.slice(1)]
    : ["game", "versions", String(id), ...parts];
}

export function openBuildFile(id, path) {
  return readOpfsFile(buildStorageParts(id, path));
}

export function preparedBuildFor(state, active = state.active) {
  const candidate = state.preparedBuild;
  if (!active || state.active?.id !== active.id || state.active.manifestHash !== active.manifestHash ||
      state.pending || state.preparing || state.dictionaryJournal ||
      !Number.isSafeInteger(candidate?.id) || candidate.id < 1 || candidate.id === active.id ||
      !revisionPattern.test(candidate.manifestHash) ||
      candidate.baseId !== active.id || candidate.baseHash !== active.manifestHash ||
      Object.hasOwn(state.committed ?? {}, candidate.id)) return null;
  return {...candidate, cacheName:buildCandidatePrefix + candidate.manifestHash};
}

export async function rememberPreparedBuild(candidate, active) {
  const record = {id:candidate.id, manifestHash:candidate.manifestHash,
    baseId:active.id, baseHash:active.manifestHash};
  await reorsgClientBuildState(state => {
    if (state.active?.id === active.id && state.active.manifestHash === active.manifestHash &&
        !state.pending && !state.preparing && !state.dictionaryJournal &&
        !Object.hasOwn(state.committed ?? {}, record.id))
      return {...state, preparedBuild:record};
  });
}

export async function discardUncommittedBuild({id, manifestHash}) {
  if (!Number.isSafeInteger(id) || id < 1 || !revisionPattern.test(manifestHash))
    throw new Error("Invalid Build candidate");
  const state = await reorsgClientBuildState();
  if ([state.active, state.pending?.previous, selectedBuild].some(build => build?.id === id) ||
      Object.hasOwn(state.committed ?? {}, id) ||
      Object.values(state.retired ?? {}).includes(buildCandidatePrefix + manifestHash) ||
      state.preparing || state.pending || state.dictionaryJournal)
    throw new Error("Client Build is in use");
  const manifest = await readOpfsFileIfPresent(buildStorageParts(id, staticManifestPath));
  if (manifest && await digest(await manifest.arrayBuffer()) === manifestHash) {
    for (const parent of [["assets", ".versions"], ["game", "versions"]]) {
      try {
        const root = await opfsDirectory(parent);
        await root.removeEntry(String(id), {recursive:true});
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
    }
  }
  await caches.delete(buildCandidatePrefix + manifestHash);
  await reorsgClientBuildState(current => {
    if (current.preparedBuild?.id === id && current.preparedBuild.manifestHash === manifestHash)
      return {...current, preparedBuild:null};
  });
}
