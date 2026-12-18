import {fail, ok} from "../../shared/io.js";
import {assetHash} from "../../data/storage/asset-blob.js";

export function captureAdmissionAssets(signal, {isRevisionCurrent, isUseCurrent, readPhysicalAsset, forget}) {
  const files = new Map();
  const assetChecks = new Set();
  const uses = new Map();
  const tracked = {files, uses, changed:false, closed:false, writerHeld:false};
  const active = () => !signal.aborted && isRevisionCurrent() && !tracked.changed && !tracked.closed;
  const usesCurrent = () => {
    for (const [key, use] of uses) {
      if (!isUseCurrent(key, use)) return false;
    }
    return true;
  };
  const failChanged = () => ({...fail("準備済みのクエスト素材が変更されました。"),
    code:"QUEST_ADMISSION_ASSETS_CHANGED"});
  const verifyLocked = async () => {
    if (!active() || !usesCurrent()) return failChanged();
    for (const [path, expectedHash] of files) {
      let actualHash;
      try {
        const blob = await readPhysicalAsset(path);
        actualHash = await assetHash(blob, signal);
      } catch (error) {
        if (error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError" && !signal.aborted)
          throw error;
      }
      if (!active() || actualHash !== expectedHash) {
        tracked.changed = true;
        return failChanged();
      }
    }
    for (const check of assetChecks) {
      if (!active()) return failChanged();
      const verified = await check();
      if (!verified.ok) {
        tracked.changed = true;
        return verified;
      }
    }
    return active() && usesCurrent() ? ok(null) : failChanged();
  };
  const resources = {
    active:() => active() && usesCurrent(), verifyLocked,
    registerAssetCheck:check => assetChecks.add(check),
    verify:() => navigator.locks.request("asset-storage-io", {mode:"shared", signal}, verifyLocked),
    commitWithin:commit => navigator.locks.request("asset-storage-io", {mode:"shared", signal}, async () => {
      const verified = await verifyLocked();
      return verified.ok ? commit() : verified;
    }),
    // Retry validation runs inside the storage writer's exclusive lock.
    async withAssetWriter(work) {
      tracked.writerHeld = true;
      try { return await work(); }
      finally { tracked.writerHeld = false; }
    },
    close:() => {
      tracked.closed = true;
      forget();
      files.clear();
      uses.clear();
      assetChecks.clear();
    },
  };
  return {tracked, resources};
}
