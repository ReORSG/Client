import {userError} from "../../shared/user-error.js";

export function createAssetImportDialogs({importResult, overwritePolicy, overwriteReset, cancelAssetImport}) {
  function updateOverwritePolicy(job) {
    overwritePolicy.hidden = overwriteReset.hidden = job.overwrite === "ask";
    overwritePolicy.textContent = job.overwrite === "overwrite"
      ? "残りの対象は確認済みの条件で上書きします。" : "残りの上書き対象はスキップします。";
  }

  async function importDialog(dialog, job) {
    dialog.returnValue = "";
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
    dialog.showModal();
    await closed;
    if (dialog.returnValue === "cancel_job" && job) cancelAssetImport();
    return dialog.returnValue;
  }

  async function choosePendingAssignment(name, match, job) {
    const dialog = document.querySelector("#recovery-import-pending");
    const category = document.querySelector("#recovery-pending-category");
    const target = document.querySelector("#recovery-pending-target");
    const label = document.querySelector("#recovery-pending-target-label");
    document.querySelector("#recovery-pending-file").textContent = name;
    const title = document.querySelector("#recovery-pending-title");
    const reason = document.querySelector("#recovery-pending-reason");
    if (match.generationId === null) {
      title.textContent = "素材辞書の準備が必要です";
      reason.textContent = userError("ASSET_IMPORT_DICTIONARY_NOT_READY",
        "端末に有効な素材辞書がありません。素材は保留に保存でき、配布データを再ダウンロードした後に照合できます。");
    } else if (match.status === "selection_required") {
      title.textContent = "保存先を選ばなかった素材を保留";
      reason.textContent = "保存先を決めるまで、この素材はゲームで使われません。";
    } else {
      title.textContent = "辞書にない素材を保留";
      reason.textContent = userError("ASSET_IMPORT_NAME_UNLISTED",
        "端末の素材辞書（世代 " + match.generationId + "）に、このファイル名がありません。");
    }
    category.value = "";
    target.value = "";
    const showTarget = () => {
      const character = category.value.includes("Character");
      label.hidden = target.disabled = !character;
      target.required = character;
    };
    category.onchange = showTarget;
    showTarget();
    const dialogResult = await importDialog(dialog, job);
    return dialogResult === "save"
      ? {category: category.value, targetId: target.disabled ? null : target.valueAsNumber}
      : null;
  }

  async function chooseImportGroup(name, groups, job) {
    const dialog = document.querySelector("#recovery-import-candidates");
    const select = document.querySelector("#recovery-candidate-group");
    const paths = document.querySelector("#recovery-candidate-paths");
    document.querySelector("#recovery-candidate-file").textContent = name;
    const options = Object.entries(groups).map(([hash, destinations]) =>
      new Option(destinations.map(path => "./assets/" + path).join("、"), hash));
    select.replaceChildren(new Option("候補を選択してください", ""), ...options);
    const renderPaths = () => {
      paths.textContent = (groups[select.value] ?? []).map(path => "./assets/" + path).join("、");
    };
    select.onchange = renderPaths;
    renderPaths();
    const result = await importDialog(dialog, job);
    return result === "apply" && Object.hasOwn(groups, select.value) ? select.value : null;
  }

  async function chooseImportOverwrite(name, receipt, count, job) {
    importResult.textContent = "上書き確認待ち…";
    const dialog = document.querySelector("#recovery-import-overwrite");
    document.querySelector("#recovery-overwrite-file").textContent = name;
    document.querySelector("#recovery-overwrite-paths").textContent = receipt.paths.join("\n");
    document.querySelector("#recovery-overwrite-fingerprints").textContent = [
      `新しい素材：${receipt.size} バイト\nSHA-256：${receipt.hash}`,
      ...receipt.previous.filter(([, hash]) => hash !== null).map(([path, hash, size]) =>
        `${path}：${size} バイト\nSHA-256：${hash}`),
    ].join("\n\n");
    const repeatLabel = document.querySelector("#recovery-overwrite-repeat");
    const repeat = repeatLabel.querySelector("input");
    repeatLabel.hidden = count < 2;
    repeat.checked = false;
    const result = await importDialog(dialog, job);
    const decision = result === "overwrite" ? "overwrite" : "skip";
    if (count > 1 && repeat.checked && ["overwrite", "skip"].includes(result)) {
      job.overwrite = decision;
      updateOverwritePolicy(job);
    }
    return decision;
  }

  async function chooseInputConflict(name, group, job) {
    importResult.textContent = "候補選択待ち…";
    const dialog = document.querySelector("#recovery-import-conflict");
    document.querySelector("#recovery-conflict-file").textContent = name;
    const select = document.querySelector("#recovery-conflict-choice");
    select.replaceChildren(new Option("取り込むファイルを選択", ""),
      ...group.map((file, index) => new Option(file.path, String(index))));
    const result = await importDialog(dialog, job);
    return result === "apply" ? group[Number(select.value)] : null;
  }

  return {importDialog, choosePendingAssignment, chooseImportGroup, chooseImportOverwrite,
    chooseInputConflict, updateOverwritePolicy};
}
