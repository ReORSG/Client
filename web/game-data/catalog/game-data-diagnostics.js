import {boundary} from "../../shared/io.js";
import {storageError, userError as displayError} from "../../shared/user-error.js";

export const writerStopMessage = "配布データを書き込む処理が停止したことを確認できません。ほかのタブや同じアプリを閉じて再試行してください。解消しない場合はブラウザーを終了して開き直し、再試行してください。";

export const audioErrorMessages = {
  header_invalid: "音声ファイルの形式を確認できませんでした。",
  key_not_found: "この音声ファイルを再生するための復号鍵が見つかりませんでした。",
  decrypt_failed: "音声ファイルを復号できませんでした。",
  pcm_decode_failed: "音声ファイルを再生できる形式に変換できませんでした。",
  audio_output_failed: "音声を出力できませんでした。",
};

export const sceneDataMessages = {
  ...audioErrorMessages,
  ASSET_DICTIONARY_MISSING: "画像や音声を読み込むための素材辞書がありません。",
  ASSET_DICTIONARY_READ_FAILED: "画像や音声を読み込むための素材辞書を開けませんでした。",
  ASSET_DICTIONARY_INVALID: "画像や音声を読み込むための素材辞書に問題があります。",
  ASSET_DICTIONARY_UNAVAILABLE: "画面に必要な画像や音声の情報を読み込めませんでした。",
  ASSET_LOCAL_MISSING: "画面に必要な素材本体が端末にありません。配布データや辞書の再取得では、この素材は追加されません。",
  ASSET_DISTRIBUTION_UNCONFIGURED: "ゲームデータの配信元が設定されていません。",
  SCENE_DATA_MISSING: "画面を表示するためのデータがありません。",
  SCENE_DATA_READ_FAILED: "画面のデータを読み込めませんでした。",
  SCENE_DATA_INVALID: "画面のデータを利用できません。",
  PUBLISHED_SCENE_INVALID: "配布元の画面データに不正があります。配布元の修正が必要です。",
  SCENE_INDEX_INVALID: "画面の一覧を読み込めませんでした。ゲームデータを再ダウンロードしてください。",
  SCENE_REQUIRED_ASSET_UNAVAILABLE: "画面に必要な画像や音声を読み込めませんでした。",
  SCENE_TRANSITION_TIMEOUT: "画面の準備が制限時間内に完了しませんでした。もう一度お試しください。",
  SCENE_TRANSITION_DRAINING: "前の画面準備が終了するまでお待ちください。",
  QUEST_SCENE_ENTRY_REQUIRED: "この画面を開くためのクエスト状態を確認できません。",
};

export function gameDataError(failure, fallbackCode, fallbackMessage) {
  const detail = {error: failure.error, path: failure.path, diagnostic: failure.diagnostic,
    blockers: failure.blockers};
  const options = {
    record:failure.kind !== "deferred",
    component:failure.dataType === "manifest" ? "static_distribution" : "game_data",
    operation:failure.logContext?.stage ?? "prepare",
    detail:{...failure.logContext, path:failure.path ?? failure.logContext?.path,
      scene:failure.scene ?? failure.logContext?.scene,
      scene_reference:failure.reference ?? failure.logContext?.scene_reference,
      diagnostic:failure.diagnostic ?? failure.reason ?? failure.logContext?.diagnostic, data_type:failure.dataType,
      http_status:failure.httpStatus ?? failure.logContext?.http_status,
      game_assets_commit:failure.commitSha, old_active_usable:failure.previousActive},
    exception:failure.exception, occurrence:failure.exception ?? failure,
  };
  const userError = (code, message, displayDetail) => displayError(code, message, displayDetail, options);
  if (failure.reason === "writer_stop_unconfirmed") {
    options.record = true;
    return userError(failure.code ?? "ASSET_IMPORT_RECOVERY_REQUIRED", writerStopMessage, detail);
  }
  const sceneCode = failure.code ?? failure.startupCode;
  if (sceneCode === "STORAGE_BUSY") {
    return userError(sceneCode, "素材や保存データを別の処理で使用しています。処理終了後にもう一度お試しください。", detail);
  }
  if (Object.hasOwn(sceneDataMessages, sceneCode)) {
    const startupMessage = failure.startupCode === "ASSET_DICTIONARY_UNAVAILABLE" ? failure.startupMessage : undefined;
    return userError(sceneCode, startupMessage ?? sceneDataMessages[sceneCode], detail);
  }
  if (failure.code === "CLIENT_DISTRIBUTION_MANIFEST_MISSING")
    return userError(failure.code, failure.startupMessage, detail);
  if (failure.code === "CLIENT_BUILD_UPDATE_REQUIRED")
    return userError(failure.code,
      "修正版を使うにはClientの更新が必要です。タイトルの設定から「更新を適用」を選んでください。", detail);
  if (["MANAGED_ASSET_DESTINATION_CONFLICT", "MANAGED_ASSET_UPDATE_DEFERRED"].includes(failure.code))
    return userError(failure.code, failure.error, detail);
  if (failure.masterDiagnostics?.length || failure.invalidCsv?.length)
    options.detail.master_diagnostics = [...(failure.masterDiagnostics ?? []), ...(failure.invalidCsv ?? [])];
  if (failure.code === "MASTER_DUPLICATE_ID") {
    return userError(failure.code,
      "マスターデータに重複IDがあります。同じ配布データを再ダウンロードしても解消しません。配布元の修正が必要です。");
  }
  if (failure.code === "ASSET_DICTIONARY_REVISION_MISMATCH")
    return userError(failure.code, "修正版には異なる素材辞書が含まれています。現在の配布データを保持しました。", detail);
  if (failure.kind === "invalid_published_data")
    return userError(failure.code, failure.error, detail);
  switch (failure.code === "GAME_DATA_MISSING" ? "missing" : failure.kind) {
    case "corrupt":
      return userError(failure.dataType === "quest" ? "QUEST_DATA_CORRUPT" : "GAME_DATA_CORRUPT",
        failure.error, detail);
    case "missing":
      return userError("GAME_DATA_MISSING", "必要なゲームデータがありません。再ダウンロードしてください。", detail);
    case "network":
      return userError("GAME_DATA_DOWNLOAD_FAILED", "ゲームデータをダウンロードできませんでした。通信環境を確認してください。", detail);
    case "storage_full":
      return userError("GAME_DATA_STORAGE_FULL", "端末の空き容量を確保してから再試行してください。", detail);
    case "unsupported":
      return userError("GAME_DATA_UNSUPPORTED", "このゲームデータの形式には対応していません。", detail);
    case "deferred":
      if (failure.diagnostic === "revision_view_changed")
        return userError("GAME_DATA_UPDATE_DEFERRED", failure.error, detail);
      if (failure.diagnostic === "operator_dictionary_update_disabled")
        return userError("GAME_DATA_UPDATE_DEFERRED",
          "運営が素材辞書の更新を停止しています。現在の配布データを保持しました。", detail);
      if (["operator_policy_unavailable", "invalid_operator_policy"].includes(failure.diagnostic))
        return userError("GAME_DATA_UPDATE_DEFERRED",
          "運営の素材辞書更新設定を確認できませんでした。現在の配布データを保持しました。", detail);
      return userError("GAME_DATA_UPDATE_DEFERRED",
        "進行中のクエストか未確認の報酬があるため、ゲームデータの切り替えを保留しています。", detail);
    default:
      return storageError(failure, fallbackCode, fallbackMessage, detail, options);
  }
}

export function showMasterDiagnostics(container, failure) {
  const groups = [...(failure?.masterDiagnostics ?? []), ...(failure?.invalidCsv ?? [])];
  container.hidden = groups.length === 0;
  container.textContent = "";
  if (container.hidden) return;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "マスターデータの診断詳細";
  const text = document.createElement("pre");
  const lines = (group, positions = group.positions) => group.code === "invalid_csv" ? [
    group.code + " " + group.master,
    group.path + " / SHA-256 " + group.sha256,
    group.reason,
  ].join("\n") : [
    group.code + " " + group.master + " ID " + group.id + "（" + group.count + "件）",
    group.path + " / SHA-256 " + group.sha256,
    positions.map(({line}) => line + "行目").join("、"),
  ].join("\n");
  const heading = [
    failure.commitSha && "GameAssets: " + failure.commitSha,
    "影響範囲：この配布集合の有効化と、対象マスターを必要とする機能",
    failure.previousActive === true ? "検証済みの旧データで利用可能な機能は継続できます。"
      : failure.previousActive === false ? "代わりに利用できる検証済みデータがありません。" : null,
  ].filter(Boolean).join("\n");
  const previous = document.createElement("button");
  const next = document.createElement("button");
  const copy = document.createElement("button");
  previous.textContent = "前の診断";
  next.textContent = "次の診断";
  copy.textContent = "診断情報をコピー";
  let index = 0;
  let offset = 0;
  const pageSize = 100;
  const show = () => {
    const group = groups[index];
    const positions = group.positions?.slice(offset, offset + pageSize);
    const range = group.count > pageSize ? `（出現位置 ${offset + 1}～${offset + positions.length}）` : "";
    text.textContent = heading + "\n" + (index + 1) + "/" + groups.length + range + "\n" + lines(group, positions);
    previous.disabled = index === 0 && offset === 0;
    next.disabled = index === groups.length - 1 && offset + pageSize >= (group.count ?? 0);
  };
  previous.onclick = () => {
    if (offset > 0) offset -= pageSize;
    else offset = Math.floor(Math.max(0, (groups[--index].count ?? 0) - 1) / pageSize) * pageSize;
    show();
  };
  next.onclick = () => {
    if (offset + pageSize < (groups[index].count ?? 0)) offset += pageSize;
    else { index++; offset = 0; }
    show();
  };
  copy.onclick = async () => {
    const copied = await boundary(() => navigator.clipboard.writeText(
      heading + "\n\n" + groups.map(group => lines(group)).join("\n\n")));
    copy.textContent = copied.ok ? "診断情報をコピーしました" : "コピーできませんでした";
  };
  details.append(summary, text, previous, next, copy);
  container.append(details);
  show();
}
