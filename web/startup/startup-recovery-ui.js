import {gameDataError, showMasterDiagnostics} from "../game-data/catalog/game-data-diagnostics.js";
import {isStorageWaitFailure} from "../storage/storage-wait-ui.js";

export function createStartupProgress({message, count, byteCount, gauge}) {
  let phase = "";
  return {
    get phase() { return phase; },
    reset() {
      byteCount.hidden = true;
      if (count) count.hidden = true;
      if (gauge) gauge.hidden = true;
      phase = "端末準備";
    },
    finish() {
      if (count) count.hidden = true;
      if (gauge) gauge.hidden = true;
      byteCount.hidden = true;
    },
    update(signal, task, completed, total, bytes) {
      if (signal.aborted) return;
      const sameTask = phase === task;
      phase = task;
      message.textContent = task;
      const determinate = Number.isSafeInteger(total) && total >= 0 &&
        Number.isSafeInteger(completed) && completed >= 0 && completed <= total;
      count.hidden = false;
      count.textContent = determinate ? `${completed} / ${total}` : "件数集計中";
      if (gauge) {
        gauge.hidden = false;
        if (determinate) {
          gauge.max = total || 1;
          gauge.value = total === 0 ? 1 : completed;
        } else gauge.removeAttribute("value");
      }
      const amount = bytes?.expanded ?? bytes?.received;
      if (Number.isSafeInteger(amount) && amount >= 0) {
        const format = new Intl.NumberFormat("ja-JP");
        byteCount.hidden = false;
        const label = bytes.expanded === undefined ? "受信済み" : "展開済み";
        byteCount.textContent = `${label} ${format.format(amount)} バイト` +
          (Number.isSafeInteger(bytes.total) ? ` ／ 対象 ${format.format(bytes.total)} バイト` : "");
      } else if (!sameTask) {
        byteCount.hidden = true;
      }
    },
  };
}

export function showStartupDistributionStatus(outcome) {
  const distributionStatus = document.querySelector("#startup-distribution-status");
  distributionStatus.hidden = !outcome.publication;
  if (outcome.publication) {
    const {stored, total} = outcome.publication;
    const remainder = outcome.kind === "storage_full" ? "。空き容量を確保すると保存を再試行できます。"
      : "。残りの配布ファイルを取得すると準備が完了します。";
    distributionStatus.textContent = "配布ファイルの保存 " + stored + "/" + total + " 件" +
      (stored < total ? remainder : "。");
  }
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), outcome);
}

export function showStartupRecovery(outcome, {
  signal, startupPhase, retry, redownload, recoveryDescription, message, startupErrorContext,
}) {
  const cancelled = signal.aborted && outcome.startupCode !== "TITLE_PREPARE_TIMEOUT";
  document.querySelector("#loading").hidden=true;
  const reopen = outcome.startupCode === "CLIENT_BUILD_MISMATCH";
  retry.textContent = reopen ? "起動ページを開き直す"
    : outcome.initialTitlePending ? "タイトル表示を再試行"
    : outcome.setup ? "初回準備を再試行" : "起動を再試行";
  recoveryDescription.textContent = "";
  message.textContent = outcome.setup && !outcome.error && !outcome.kind
    ? "初回の準備"
    : cancelled
    ? "ダウンロードを中止しました。再試行すると保存済みのファイルを確認して再開します。"
    : gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
      outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
  const missingAsset = outcome.code === "ASSET_LOCAL_MISSING" || outcome.startupCode === "ASSET_LOCAL_MISSING" ||
    outcome.exception?.supportCode === "ASSET_LOCAL_MISSING";
  if (missingAsset) message.textContent = "ゲーム素材を追加すると続けられます。\n" + message.textContent;
  const path = outcome.path ?? outcome.logContext?.path;
  const oldData = outcome.previousActive === true ? "保存済みの検証済みデータで利用できる機能は継続できます。"
    : outcome.previousActive === false ? "代わりに利用できる検証済みデータがありません。" : "";
  const diagnostic = outcome.diagnostic ?? outcome.reason ?? outcome.logContext?.diagnostic;
  const cause = typeof diagnostic === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(diagnostic)
    ? `\n原因コード：${diagnostic}` : "";
  const scene = typeof outcome.scene === "string" ? `Scene：${outcome.scene}` : "";
  const reference = typeof outcome.reference === "string" ? `参照：${outcome.reference}` : "";
  const dependency = typeof outcome.logContext?.dependency_reference === "string"
    ? `依存素材：${outcome.logContext.dependency_reference}` : "";
  const storageLock = typeof outcome.logContext?.storage_lock === "string"
    ? `ロック：${outcome.logContext.storage_lock}` : "";
  startupErrorContext.hidden = cancelled || (typeof path !== "string" && !scene && !reference && !oldData && !cause && !storageLock);
  if (!startupErrorContext.hidden) {
    const phase = outcome.logContext?.stage ?? startupPhase;
    const target = typeof path === "string" && path !== outcome.reference ? `対象：${path}` : "";
    startupErrorContext.querySelector("p").textContent =
      [`処理：${phase}`, scene, reference, dependency, target, storageLock, oldData].filter(Boolean).join("\n") + cause;
    if (scene && outcome.startupCode === "INITIAL_SCENE_RESOURCE_UNAVAILABLE") startupErrorContext.open = true;
  }
  redownload.disabled=!window.isSecureContext||!navigator.storage?.getDirectory;
  if (outcome.kind === "invalid_published_data") redownload.textContent = "修正版を確認";
  if (outcome.kind === "storage_full" || missingAsset)
    redownload.hidden = true;
  if (reopen || outcome.code === "ASSET_DICTIONARY_READ_FAILED")
    redownload.hidden = true;
  if (outcome.reason === "writer_stop_unconfirmed") {
    retry.textContent = "復旧を再試行";
    redownload.hidden = true;
  }
  if (isStorageWaitFailure(outcome) && outcome.startupCode !== "TITLE_PREPARE_TIMEOUT") redownload.hidden = true;
}
