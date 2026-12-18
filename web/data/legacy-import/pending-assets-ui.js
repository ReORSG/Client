import {boundary} from "../../shared/io.js";
import {userError} from "../../shared/user-error.js";
import {listWaitingImportJobs} from "./asset-import-records.js";
import {listPendingAssets} from "./asset-operation-recovery.js";

export async function showPendingAssets({getSource, pendingList, importResult, placeWaitingAssets,
  selectWaitingAssets, getImportChoice, importRecoveryFiles, resolveRecoveryPendingAsset, discardWaitingAssets, retryImportSource}) {
  pendingList.disabled = true;
  const source = getSource();
  const output = document.querySelector("#recovery-pending-list-result");
  output.hidden = false;
  output.textContent = "保留素材を確認しています…";
  const result = await boundary(async () => Promise.all([listPendingAssets(), listWaitingImportJobs()]));
  if (getSource() !== source) return;
  pendingList.disabled = false;
  if (!result.ok) {
    output.textContent = userError("PENDING_ASSETS_READ_FAILED", "保留中の素材を読み込めませんでした。", result.error);
    return;
  }
  const [assets, jobs] = result.value;
  const rows = jobs.map(job => {
    const row = document.createElement("p");
    const status = {
      paused: "一時停止中（データ保持）", source_unavailable: "入力を利用できません", storage_failed: "空き容量を確認してください",
      awaiting_placement: "配置待ち", recovery_required: "復旧が必要です",
      completed_with_issues: "確認が必要な項目があります",
    }[job.status];
    const unread = job.enumerated ? `未読込み ${job.unread} 件` : `列挙未完了（判明済みの未読込み ${job.unread} 件）`;
    const reselect = job.unread || !job.enumerated ? "。元データの再選択が必要です" : "";
    row.textContent = `${job.label} — ${status}。読込み済み ${job.read} 件、` +
      `配置待ち ${job.ready} 件（${job.readyBytes.toLocaleString("ja-JP")} バイト）、` +
      `配置完了 ${job.placed} 件、${unread}、問題 ${job.issues} 件${reselect}。`;
    if (job.ready > 0 && job.enumerated && job.status !== "recovery_required") {
      const place = document.createElement("button");
      place.type = "button";
      place.textContent = "配置待ちをすべて配置";
      place.onclick = () => void placeWaitingAssets(job);
      const select = document.createElement("button");
      select.type = "button";
      select.textContent = "選択して配置";
      select.onclick = () => void selectWaitingAssets(job);
      row.append(" ", place, " ", select);
    }
    if (job.retryable > 0 && job.enumerated && job.status !== "recovery_required") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "失敗・スキップを選択して再試行";
      retry.onclick = () => void selectWaitingAssets(job, true);
      row.append(" ", retry);
    }
    if (job.sourceRetry > 0 && job.enumerated && job.status !== "recovery_required") {
      const retrySource = document.createElement("button");
      retrySource.type = "button";
      retrySource.textContent = "元データで失敗・スキップを再試行";
      retrySource.onclick = () => void retryImportSource(job);
      row.append(" ", retrySource);
    }
    if ((!job.enumerated || job.unread > 0) &&
        ["paused", "source_unavailable", "storage_failed"].includes(job.status)) {
      const resume = document.createElement("button");
      resume.type = "button";
      resume.textContent = "残りの読込みを再開";
      resume.onclick = () => {
        const importChoice = getImportChoice();
        if (!importChoice || (importChoice.kind ?? "file") !== job.sourceKind) {
          importResult.hidden = false;
          importResult.textContent = "先に取り込み元と同じ種類のファイル・フォルダー・ZIPを選択してください。";
          return;
        }
        if (window.confirm("選択した元データで未読込みの素材を再開しますか？ ハッシュが未記録の素材は、今回選択した内容を検証して使用します。"))
          void importRecoveryFiles(job.move, job);
      };
      row.append(" ", resume);
    }
    if (job.ready > 0 && job.enumerated && job.status !== "recovery_required") {
      const discard = document.createElement("button");
      discard.type = "button";
      discard.textContent = "配置待ちデータを破棄";
      discard.onclick = () => void discardWaitingAssets(job);
      row.append(document.createElement("br"), discard);
    }
    return row;
  });
  for (const {id, name, category, targetId, status, issue} of assets) {
    const row = document.createElement("p");
    const target = targetId === null ? "" : ` / ${targetId}`;
    const state = issue || status === "invalid"
      ? userError("PENDING_ASSET_INVALID", "この素材を読み込めませんでした。", issue)
      : "保留中";
    row.textContent = `${name} — ${category}${target} — ${state}`;
    if (status !== "invalid") {
      const resolve = document.createElement("button");
      resolve.type = "button";
      resolve.textContent = "辞書で再照合";
      resolve.onclick = () => void resolveRecoveryPendingAsset(Number(id), name);
      row.append(" ", resolve);
    }
    rows.push(row);
  }
  output.replaceChildren(...rows);
  if (rows.length === 0) output.textContent = "配置待ちや中断した取り込みはありません。";
}
