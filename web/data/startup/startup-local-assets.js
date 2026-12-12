import {SceneAssets} from "../../scene/scene-assets.js";
import {boundary, ok} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {beginAssetWriterRecovery} from "../storage/asset-writer-state.js";
import {pendingRecoveryImports, recoverInterruptedImports} from "../storage/recovery-import-journal.js";

export async function prepareStartupLocalAssets() {
  const checked = await boundary(async () => {
    await navigator.storage.getDirectory();
    if (!(await pendingRecoveryImports()).length) return;
    await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      await beginAssetWriterRecovery();
      await recoverInterruptedImports(await pendingRecoveryImports());
    });
  });
  if (!checked.ok) return {...checked,
    startupCode:"LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage:"ブラウザーの保存領域を開けませんでした。ページを再読み込みしてください。"};
  return ok(new SceneAssets());
}
