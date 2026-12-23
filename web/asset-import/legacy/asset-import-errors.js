import {userError} from "../../shared/user-error.js";
import {gameDataError} from "../../game-data/catalog/game-data-diagnostics.js";

export const writerStopMessage = "以前の素材書込みの終了を確認できません。ほかのタブやホーム画面から開いたアプリを閉じて、復旧を再試行してください。続く場合はブラウザーを終了し、開き直してから再試行してください。";
export const importPausedMessage = "一時停止しました。保存済みのデータは保持されます。";

const importErrorMessages = {
  ASSET_IMPORT_EMPTY_FILE: "空のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_UNSUPPORTED: "この種類のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_CHECK_FAILED: "ファイルの内容を確認できませんでした。素材ファイルを確認してください。",
  ASSET_IMPORT_SELECTION_CHANGED: "選んだ素材や保存先の情報が変更されました。ファイルを選び直してください。",
  ASSET_IMPORT_ZIP_INVALID: "このZIPの内容を確認できませんでした。",
  ASSET_IMPORT_DICTIONARY_CHANGED: "素材辞書が変更されたため、取り込みを停止しました。",
  ASSET_IMPORT_MOVE_PERMISSION_REQUIRED: "元ファイルを削除する許可がありません。コピーを選んでください。",
  ASSET_IMPORT_SOURCE_UNAVAILABLE: "取り込み元を読み込めなくなったため、取り込みを停止しました。",
  ASSET_IMPORT_ZIP_ENTRY_INVALID: "ZIP 内のこのファイルを展開できませんでした。",
  ASSET_IMPORT_WORKER_STOPPED: "素材を確認する処理が停止しました。取り込みをやり直してください。",
  ASSET_IMPORT_RECOVERY_REQUIRED: "復旧が必要です。ページを再読み込みして素材の状態を確認してください。",
};

export function importFailure(failure, fallbackCode, fallbackMessage) {
  if (failure.reason === "writer_stop_unconfirmed")
    return userError(failure.reason, writerStopMessage);
  if (Object.hasOwn(importErrorMessages, failure.code))
    return userError(failure.code, importErrorMessages[failure.code], failure.error);
  return gameDataError(failure, fallbackCode, fallbackMessage);
}

export function describeImportInterruption(error, aborted, total, discovered) {
  const code = error?.supportCode;
  const blockedRecovery = code === "ASSET_IMPORT_RECOVERY_REQUIRED";
  if (aborted && !blockedRecovery) {
    return {blockedRecovery, stopped: total === null
      ? `${importPausedMessage} 発見済み ${discovered}件` : importPausedMessage};
  }
  if (code === "ASSET_IMPORT_FOLDER_READ_FAILED") {
    return {blockedRecovery, stopped: userError(code,
      "フォルダー内のファイルを確認できませんでした。フォルダーを選び直してください。", error)};
  }
  return {blockedRecovery, stopped: importFailure({
    code, reason: error?.reason, error,
    kind: error?.name === "QuotaExceededError" ? "storage_full" : undefined,
  }, "ASSET_IMPORT_FAILED", "素材を取り込めませんでした。")};
}
