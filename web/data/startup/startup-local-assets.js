import {SceneAssets} from "../../scene/scene-assets.js";
import {boundary, ok} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {beginAssetWriterRecovery} from "../storage/asset-writer-state.js";
import {pendingRecoveryImports, recoverInterruptedImports} from "../storage/recovery-import-journal.js";
import {clearAcknowledgedStoryReturns, recoverInitialOwnership} from "../../economy/offline-economy.js";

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
  const economy = await recoverInitialOwnership();
  if (economy.code === "OFFLINE_PROGRESS_INCOMPATIBLE") return {...economy,
    startupCode:economy.code,
    startupMessage:"保存済みの進行データを確認できません。復旧可能な保存データが必要です。"};
  if (!economy.ok) return {...economy,
    startupCode:"INITIAL_OWNERSHIP_RECOVERY_FAILED",
    startupMessage:"初回配布の保存を復旧できませんでした。ページを再読み込みしてください。"};
  const storyReturns = await clearAcknowledgedStoryReturns();
  if (!storyReturns.ok) return {...storyReturns,
    startupCode:"STORY_RETURN_RECOVERY_FAILED",
    startupMessage:"確認済みクエストの帰還情報を整理できませんでした。起動を再試行してください。"};
  return ok(new SceneAssets());
}
