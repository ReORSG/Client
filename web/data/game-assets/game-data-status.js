import {gameDataError, showMasterDiagnostics} from "./game-data-diagnostics.js";
import {boundary} from "../../shared/io.js";

export function createGameDataStatus({dataRetry, current, source, checkGameDataRevision, redownload}) {
  const taskLabel = document.querySelector("#game-data-task");
  const progress = document.querySelector("#game-data-progress");
  const progressCount = document.querySelector("#game-data-progress-count");

  const showDataStatus = result => {
    if (!current()) return;
    const status = document.querySelector("#game-data-status");
    const failures = result.failures?.length ? result.failures : result.ok ? [] : [result];
    status.textContent = [...new Set(failures.map(failure =>
      gameDataError(failure, "GAME_DATA_LOAD_FAILED", "ゲームデータを読み込めませんでした。")))].join("\n");
    status.hidden = failures.length === 0;
    showMasterDiagnostics(document.querySelector("#game-data-master-diagnostics"), result);
    const checkRevision = result.kind === "invalid_published_data";
    dataRetry.textContent = checkRevision ? "修正版を確認" : "ゲームデータを再ダウンロード";
    dataRetry.hidden = failures.length === 0 || source === null;
    if (checkRevision) {
      const diagnostics = status.textContent;
      const check = async () => {
        if (dataRetry.disabled) return;
        dataRetry.disabled = true;
        try {
          const checked = await boundary(checkGameDataRevision);
          if (!current() || dataRetry.onclick !== check) return;
          const message = checked.ok ? checked.value.userMessage :
            gameDataError(checked, "GAME_DATA_REVISION_CHECK_FAILED", "修正版を確認できませんでした。");
          status.textContent = [diagnostics, message].filter(Boolean).join("\n");
        } finally {
          if (current() && dataRetry.onclick === check) dataRetry.disabled = false;
        }
      };
      dataRetry.onclick = check;
    } else {
      dataRetry.onclick = redownload;
    }
  };
  return {
    showDataStatus,
    onProgress(task, completed, total) {
      if (!current()) return;
      taskLabel.textContent = task;
      taskLabel.hidden = progress.hidden = false;
      progressCount.hidden = total === null;
      if (total === null) progress.removeAttribute("value");
      else {
        progress.max = total;
        progress.value = completed;
        progressCount.textContent = `${completed} / ${total}`;
      }
    },
    finish() {
      if (!current()) return;
      dataRetry.disabled = false;
      taskLabel.hidden = progress.hidden = progressCount.hidden = true;
    },
  };
}
