import {userError} from "../../shared/user-error.js";
import {importFailure} from "./asset-import-errors.js";

export function renderImportPage(importEntries, importPage) {
  const pageSize = 25;
  const page = Math.max(0, Math.min(importPage, Math.ceil(importEntries.length / pageSize) - 1));
  const start = page * pageSize;
  const lines = importEntries.slice(start, start + pageSize);
  document.querySelector("#recovery-import-detail-list").textContent = lines
    .map(({path, description}) => `${path}：${description}`).join("\n") || "該当する項目がありません。";
  document.querySelector("#recovery-import-prev").disabled = page === 0;
  document.querySelector("#recovery-import-next").disabled = start + pageSize >= importEntries.length;
  return page;
}

export const importOutcomes = {
  dictionary_matched: ["新規", "保存しました。表示や再生はまだ確認できていません。"],
  replaced: ["上書き", "既存の素材を上書きしました。"],
  unchanged: ["同一内容", "同じ内容がすでに保存されています。"],
  unmatched_saved: ["保留", "保留に保存しました。"],
  skipped: ["スキップ", "保存を見送りました。"],
  override_disabled: ["スキップ", "素材の上書きが設定で許可されていません。"],
};
export function describeDirectImport(source, outcome) {
  if (outcome.result === "new_saved") return describeSavedImport(source, "dictionary_matched");
  if (outcome.result === "overwritten") return describeSavedImport(source, "replaced");
  if (outcome.result === "identical") return describeSavedImport(source, "unchanged");
  return {path: source.path, kind: "失敗", description: saveFailure(outcome)};
}

export function describeStagedImport(source, outcome) {
  const ready = outcome.state === "ready";
  return {source, path: source.path, kind: ready ? "配置待ち" : "失敗",
    description: ready ? "配置待ちに保存しました。" : saveFailure(outcome)};
}

export function describeImportFailure(source, failure, message) {
  return {path: source.path, kind: "失敗",
    description: importFailure(failure, "ASSET_IMPORT_FAILED", message)};
}

export function describeImportStop(failure, description) {
  return {blockedRecovery: failure.code === "ASSET_IMPORT_RECOVERY_REQUIRED", stopped: description};
}

export function describeSavedImport(source, status) {
  const [kind, description] = importOutcomes[status] ??
    ["失敗", userError("ASSET_IMPORT_RESULT_UNKNOWN", "取り込み結果を確認できませんでした。", status)];
  return {source, path: source.path, kind, description};
}

function saveFailure({reason, error}) {
  return importFailure({code: reason, error}, "ASSET_IMPORT_FAILED", "素材を保存できませんでした。");
}

export const excludedReasons = {
  empty_file: "空のファイルです。",
  unsupported_extension: "対象外の形式です。",
  invalid_name: "ファイル名に使用できない文字が含まれています。",
};

export function importSummary(results, total, stopped, {previouslyProcessed = 0, previouslyWaiting = 0,
  previousIssues = false} = {}) {
  const counts = new Map();
  for (const result of results) counts.set(result.kind, (counts.get(result.kind) ?? 0) + 1);
  const excluded = counts.get("除外") ?? 0;
  const finished = previouslyProcessed + results.length - excluded;
  const waiting = previouslyWaiting + (counts.get("配置待ち") ?? 0);
  const parts = ["新規", "上書き", "同一内容", "保留", "スキップ", "失敗", "除外"]
    .map(kind => `${kind} ${counts.get(kind) ?? 0}件`);
  parts.push(`配置待ち ${waiting}件`);
  parts.push(total === null ? "未処理総数未確定" : `未処理 ${total - finished}件`);
  if (previouslyProcessed) parts.push(`再開前に処理済み ${previouslyProcessed}件`);
  const needsReview = previousIssues || ["保留", "スキップ", "失敗", "除外"].some(kind => counts.has(kind));
  const outcome = needsReview ? "確認が必要な項目があります"
    : waiting > 0 ? "取り込み済み・配置待ち" : "配置完了";
  return [stopped ?? (total === 0 ? "取り込み対象のファイルがありません。" : outcome), parts.join(" ／ ")].join("\n");
}
const PROGRESS_MESSAGE_INTERVAL_MS = 100;

export function createImportProgress(panel, output, signal) {
  const tracks = ["read", "placed"].map(name => ({
    bar:panel.querySelector("#recovery-import-" + name),
    label:panel.querySelector("#recovery-import-" + name + "-count"),
  }));
  let lastMessageAt = -Infinity;
  let total = null;
  return {
    message(text, force = false) {
      if (signal.aborted) return;
      const now = performance.now();
      if (!force && now - lastMessageAt < PROGRESS_MESSAGE_INTERVAL_MS) return;
      lastMessageAt = now;
      output.textContent = text;
    },
    setTotal(count) {
      total = count;
      panel.hidden = count === 0;
      for (const {bar, label} of tracks) {
        bar.removeAttribute("value");
        if (count > 0) bar.max = count;
        label.textContent = "";
      }
    },
    setCompleted(read, placed) {
      if (!(total > 0)) return;
      for (const [index, completed] of [read, placed].entries()) {
        const {bar, label} = tracks[index];
        bar.value = completed;
        // Percentage = floor(completed items × 100 / total items).
        label.textContent = `${completed} / ${total}（${Math.floor(completed * 100 / total)}%）`;
      }
    },
  };
}
