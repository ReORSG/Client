import {SceneAssets} from "../scene/assets/scene-assets.js";
import {boundary, ok} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {beginAssetWriterRecovery} from "../storage/asset-writer-state.js";
import {pendingRecoveryImports, recoverInterruptedImports} from "../storage/recovery-import-journal.js";
import {observeSavedKuuAccess, recoverInitialOwnership} from "../economy/offline-economy.js";
import {clearAcknowledgedStoryRecovery} from "../quest/storage/story-viewing-storage.js";
import {recoverQuestPartyEdit} from "../quest/party/quest-party-storage.js";

async function observeKuuAccess() {
  const kuuAccess = await observeSavedKuuAccess();
  if (!kuuAccess.ok) reportError("KUU_ACCESS_OBSERVATION_FAILED", {
    component:"quest", operation:"observe_saved_kuu_access", exception:kuuAccess.exception,
  });
}

function observeKuuAccessOnForeground() {
  if (document.visibilityState === "visible") void observeKuuAccess();
}

export async function prepareStartupLocalAssets(signal, waitForStorage = false) {
  const checked = await boundary(async () => {
    await navigator.storage.getDirectory();
    if (!(await pendingRecoveryImports()).length) return;
    await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      await beginAssetWriterRecovery();
      await recoverInterruptedImports(await pendingRecoveryImports());
    }, {wait:waitForStorage, signal});
  });
  if (!checked.ok) return {...checked,
    exception:checked.exception,
    startupCode:"LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage:"ブラウザーの保存領域を開けませんでした。ページを再読み込みしてください。"};
  const party = await recoverQuestPartyEdit(waitForStorage ? signal : undefined);
  if (!party.ok) return {...party, startupCode:"QUEST_PARTY_EDIT_RECOVERY_FAILED",
    exception:party.exception,
    startupMessage:"クエスト編成の保存を復旧できませんでした。"};
  const economy = await recoverInitialOwnership(waitForStorage ? signal : undefined);
  if (["OFFLINE_PROGRESS_INCOMPATIBLE", "OFFLINE_ECONOMY_STATE_MISSING"].includes(economy.code)) return {...economy,
    exception:economy.exception,
    startupCode:economy.code,
    startupMessage:"保存済みの進行データを確認できません。復旧可能な保存データが必要です。"};
  if (!economy.ok) return {...economy,
    exception:economy.exception,
    startupCode:"INITIAL_OWNERSHIP_RECOVERY_FAILED",
    startupMessage:"初回配布の保存を復旧できませんでした。ページを再読み込みしてください。"};
  document.addEventListener("visibilitychange", observeKuuAccessOnForeground);
  globalThis.window?.addEventListener("pageshow", observeKuuAccessOnForeground);
  await observeKuuAccess();
  const story = await clearAcknowledgedStoryRecovery();
  if (!story.ok) reportError("STORY_RECOVERY_CLEANUP_FAILED", {
    component:"quest", operation:"clear_acknowledged_story_recovery",
    detail:{diagnostic:story.code ?? story.reason}, exception:story.exception,
  });
  return ok(new SceneAssets());
}
