import {reportError} from "./error-log.js";

const faultCode = /(?:_FAILED|_CORRUPT|_INVALID|_UNAVAILABLE|_MISMATCH|_UNSUPPORTED|_STORAGE_FULL)$/;
const normalCode = new Set(["PENDING_ASSET_INVALID", "ASSET_IMPORT_NAME_UNLISTED",
  "ASSET_IMPORT_DICTIONARY_NOT_READY", "QUEST_NOT_READY", "GACHA_NOT_READY"]);

export function userError(code, message, detail, options) {
  if (options?.record ?? (faultCode.test(code) && !normalCode.has(code))) {
    reportError(code, {
      ...options, detail:options?.detail ?? detail,
      exception:options?.exception ?? (detail instanceof Error ? detail : undefined),
      occurrence:options?.occurrence ?? (detail instanceof Error ? detail : undefined),
    });
  }
  console.error(code, detail);
  return `${message}\nエラーコード：${code}`;
}

export function storageError(failure, fallbackCode, fallbackMessage, detail = failure.error, options = {
  exception:failure.exception, occurrence:failure.exception ?? failure,
}) {
  if (failure.kind === "storage_full")
    return userError("STORAGE_FULL", "保存領域に空きがありません。空き容量を確保してからお試しください。", detail,
      {...options, record:true});
  if (failure.code === "STORAGE_LOCK_UNAVAILABLE")
    return userError(failure.code, "このブラウザーではゲームデータを安全に保存できません。", detail, options);
  if (failure.code === "STORAGE_BUSY")
    return userError(failure.code, "別の操作でデータを保存しています。その操作が終わってからお試しください。", detail,
      {...options, record:false});
  return userError(fallbackCode, fallbackMessage, detail, options);
}
