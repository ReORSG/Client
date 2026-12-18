const RESULT_PAGE_SIZE = 50;
const STATUS_DISPLAY_INTERVAL_MS = 1000;
const MIN_PROGRESS_RENDER_INTERVAL_MS = 100;

const labels = Object.freeze({matched:"追加できる", new_saved:"保存済み", overwritten:"差し替え済み", identical:"すでに保存済み",
  conflict:"競合のため保全", unmatched:"辞書に未登録", hash_mismatch:"SHA-256 不一致", selection_required:"SHA-256 不一致",
  replacement:"既存素材の差し替え", kept:"差し替えず保持", unsupported_extension:"対象外の形式", invalid:"無効なファイル",
  failed:"検証または保存に失敗", unfinished:"再選択が必要"});
const needsChoice = entry => entry.status === "conflict" || entry.status === "replacement";
const savedCount = entries => entries.filter(entry => entry.status === "new_saved" || entry.status === "overwritten").length;

function resultRow(entry, index, choices, onChoice) {
  const item = document.createElement("li");
  const name = entry.name ?? entry.file?.name ?? entry.label?.split(/[/\\]/).at(-1) ?? "";
  const description = `${index + 1}. ${name} — ${labels[entry.status] ?? entry.status}`;
  if (choices && needsChoice(entry)) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = choices.has(entry);
    checkbox.onchange = () => {
      if (checkbox.checked) choices.add(entry);
      else choices.delete(entry);
      onChoice();
    };
    const label = document.createElement("label");
    label.append(checkbox, " " + description);
    item.append(label);
  } else item.textContent = description;
  const paths = entry.writePaths ?? entry.paths ?? [];
  if (paths.length || entry.reason || entry.size !== undefined) {
    const detail = document.createElement("details");
    const heading = document.createElement("summary");
    heading.textContent = "保存先・容量・理由";
    const data = document.createElement("p");
    data.textContent = [...paths, entry.size === undefined ? "" : `${entry.size.toLocaleString()} B`, entry.reason].filter(Boolean).join("\n");
    detail.append(heading, data);
    item.append(detail);
  }
  return item;
}

export function renderAssetImportResults(root, entries, choices = null, onChoice = () => {}) {
  const get = name => root.querySelector(`#boot-asset-${name}`);
  const summary = get("summary"), details = get("details"), filter = get("filter"), results = get("results");
  const previous = get("prev"), next = get("next"), pageLabel = get("page");
  const groups = new Map();
  const all = entries.map((entry, index) => ({entry, index}));
  for (const row of all) {
    if (!groups.has(row.entry.status)) groups.set(row.entry.status, []);
    groups.get(row.entry.status).push(row);
  }
  summary.hidden = details.hidden = !entries.length;
  if (choices) {
    const count = predicate => entries.filter(predicate).length.toLocaleString();
    summary.textContent = `追加できる ${count(entry => entry.status === "matched")} 件 / すでに保存済み ${count(entry => entry.status === "identical")} 件 / 確認が必要 ${count(needsChoice)} 件 / 対象外 ${count(entry => !["matched", "identical", "conflict", "replacement"].includes(entry.status))} 件`;
  } else summary.textContent = [...groups].map(([status, rows]) => `${labels[status] ?? status} ${rows.length.toLocaleString()} 件`).join(" / ");
  const filterChoices = choices && entries.some(needsChoice);
  details.open = false;
  const options = new Map([["all", all], ...groups]);
  if (filterChoices) options.set("selection", all.filter(({entry}) => needsChoice(entry)));
  filter.replaceChildren(...[...options].map(([status, rows]) => {
    const option = document.createElement("option");
    option.value = status;
    option.textContent = `${labels[status] ?? (status === "all" ? "すべて" : "確認が必要")} (${rows.length.toLocaleString()})`;
    return option;
  }));
  filter.value = filterChoices ? "selection" : "all";
  let page = 0;
  const draw = () => {
    const rows = options.get(filter.value);
    const count = Math.ceil(rows.length / RESULT_PAGE_SIZE);
    results.replaceChildren(...rows.slice(page * RESULT_PAGE_SIZE, (page + 1) * RESULT_PAGE_SIZE)
      .map(({entry, index}) => resultRow(entry, index, choices, onChoice)));
    pageLabel.textContent = count ? `${page + 1} / ${count}` : "";
    previous.disabled = page === 0;
    next.disabled = page + 1 >= count;
  };
  filter.onchange = () => { page = 0; draw(); };
  previous.onclick = () => { page--; draw(); };
  next.onclick = () => { page++; draw(); };
  draw();
}

function createImportProgress(status, signal, selection) {
  let timer, waiting = false, progressKey;
  let progressText = selection.kind === "zip"
    ? `ZIPを受け付けました：${selection.files[0].name}\n素材辞書を確認しています`
    : "素材辞書を確認しています";
  let lastProgress = performance.now(), lastRendered = lastProgress;
  const stop = () => { if (timer !== undefined) clearInterval(timer); timer = undefined; };
  function show(force = false) {
    if (signal.aborted) return;
    const now = performance.now();
    if (!force && now - lastRendered < MIN_PROGRESS_RENDER_INTERVAL_MS) return;
    lastRendered = now;
    const seconds = Math.floor((now - lastProgress) / 1000);
    status.textContent = progressText + (waiting || seconds > 0
      ? `\n${waiting ? "保存先の応答を待っています" : "進捗の更新を待っています"}（最終進捗から ${seconds} 秒）` : "");
  }
  const start = () => { if (timer === undefined) timer = setInterval(show, STATUS_DISPLAY_INTERVAL_MS); };
  status.textContent = progressText;
  start();
  return {
    stop,
    update(task, done, total, detail = {}) {
      task = detail.task ?? task;
      if (detail.recovering) { stop(); status.textContent = task; return; }
      if (signal.aborted) return;
      start();
      waiting = detail.waiting === true;
      if (!waiting) {
        const key = JSON.stringify([task, done, total, detail.bytes, detail.verified, detail.previousDone]);
        if (key !== progressKey) { progressKey = key; lastProgress = performance.now(); }
        progressText = `${task}：${total == null ? `${done ?? 0} 件` : `${done ?? 0} 件 / 全 ${total} 件`}` +
          (detail.bytes === undefined ? "" : `・${detail.bytes.toLocaleString()} B 処理済み`);
        if (detail.previousDone !== undefined)
          progressText += `\n全体の処理済み：${detail.previousDone} 件 / 全 ${detail.selectionTotal} 件`;
      }
      show(detail.phaseStart === true || detail.phaseEnd === true);
    },
  };
}

function confirmImportPlan(root, entries, validate, {status, save, cancel, signal}) {
  const choices = new Set();
  const hasNew = entries.some(entry => entry.status === "matched");
  const updateSave = () => { save.hidden = !hasNew && !choices.size; };
  renderAssetImportResults(root, entries, choices, updateSave);
  if (!hasNew && !entries.some(needsChoice)) return null;
  signal.throwIfAborted();
  status.textContent = "内容を確認して「取り込む」を押してください。差し替える素材がある場合は明細で選択してください。";
  cancel.textContent = "戻る";
  updateSave();
  return new Promise(resolve => {
    let settled = false;
    const abort = () => finish(null);
    const finish = result => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      save.hidden = true;
      save.disabled = false;
      save.onclick = null;
      cancel.textContent = "中止";
      resolve(result);
    };
    signal.addEventListener("abort", abort, {once:true});
    save.onclick = async () => {
      if (save.disabled || (!hasNew && !choices.size)) return;
      save.disabled = true;
      try {
        const selected = new Set(choices);
        status.textContent = "保存先の空き容量を確認しています。";
        await validate(selected);
        if (!signal.aborted) finish(selected);
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
      } finally { if (!settled) save.disabled = false; }
    };
  });
}

export function installAssetImportUI(root, {importSelection, onBusy = () => {}, onComplete = () => {},
  onFailure = () => {}, canStart = () => true}) {
  const get = name => root.querySelector(`#boot-asset-${name}`);
  const files = get("files"), folder = get("folder"), zip = get("zip");
  const picker = get("picker"), folderPicker = get("folder-picker"), zipPicker = get("zip-picker");
  const status = get("status"), save = get("save"), cancel = get("cancel");
  const directoryInput = "webkitdirectory" in folder;
  const folderAvailable = directoryInput || typeof globalThis.showDirectoryPicker === "function";
  let busy = false, blocked = false, unavailable = false, selecting = false, controller;
  let zipPickerState;
  let entries = [];
  get("folder-unavailable").hidden = folderAvailable;
  const updateControls = () => {
    picker.disabled = zipPicker.disabled = busy || blocked || unavailable || selecting;
    folderPicker.disabled = busy || blocked || unavailable || selecting || !folderAvailable;
  };
  function describeSelection(addMore) {
    picker.textContent = addMore ? "不足分を追加（複数ファイル）" : "ファイルを選ぶ（複数可）";
    folderPicker.textContent = addMore ? "不足分を追加（フォルダー）" : "フォルダーを選ぶ";
    zipPicker.textContent = addMore ? "不足分を追加（ZIP）" : "ZIPを選ぶ";
  }
  const render = () => renderAssetImportResults(root, entries);
  function canSelect() {
    if (busy || blocked || unavailable || selecting) return false;
    if (canStart()) return true;
    status.textContent = "現在は素材の取り込みを開始できません。画面の準備が完了してから選び直してください。";
    return false;
  }
  async function start(selection) {
    if (!canSelect()) return;
    busy = true;
    controller = new AbortController();
    const {signal} = controller;
    const progress = createImportProgress(status, signal, selection);
    let verifying = false;
    onBusy(true);
    updateControls();
    cancel.hidden = cancel.disabled = false;
    cancel.textContent = "中止";
    cancel.onclick = () => {
      cancel.disabled = true;
      progress.stop();
      status.textContent = verifying ? "再確認を中止しています。" : "中止を受け付けました。書き込みの停止を待っています。";
      controller.abort();
    };
    entries = [];
    render();
    try {
      // Yield before enumeration so the browser can display the accepted operation.
      await new Promise(resolve => setTimeout(resolve, 0));
      controller.signal.throwIfAborted();
      entries = await importSelection(selection, {signal, onProgress:progress.update,
        confirmPlan(planned, validate) {
          progress.stop();
          entries = planned;
          return confirmImportPlan(root, entries, validate, {status, save, cancel, signal});
        }});
      progress.stop();
      render();
      const saved = savedCount(entries);
      describeSelection(true);
      status.textContent = `保存できた素材 ${saved} 件。${saved ? "素材の形式は使用時に確認します。" : "追加できる素材がありません。不足分を選び直してください。"}`;
      verifying = true;
      await onComplete(entries, {signal, onProgress:progress.update});
    } catch (error) {
      progress.stop();
      blocked = error.ioStopUnconfirmed === true || error.reason === "writer_stop_unconfirmed" || error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED";
      entries = entries.map(entry => entry.status === "matched" ? {...entry, status:"unfinished"} : entry);
      render();
      describeSelection(true);
      const cancelled = controller.signal.aborted && error.name === "AbortError";
      status.textContent = `保存できた素材 ${savedCount(entries)} 件。${blocked ? "未完了の保存の復旧が必要です。" : cancelled
        ? (verifying ? "素材の再確認を中止しました。" : "中止しました。未完了分を選び直してください。") : error.message}`;
      onFailure(error, {cancelled, blocked, source:selection.kind});
    } finally {
      progress.stop();
      cancel.hidden = true;
      cancel.onclick = null;
      busy = false;
      updateControls();
      onBusy(false);
    }
  }
  picker.addEventListener("click", () => { if (canSelect()) files.click(); });
  function finishZipPicker() {
    if (!zipPickerState) return;
    const previous = zipPickerState;
    zipPickerState = undefined;
    selecting = false;
    zipPicker.textContent = previous.label;
    if (!unavailable) status.textContent = previous.status;
    updateControls();
    onBusy(false);
  }
  zipPicker.addEventListener("click", () => {
    if (!canSelect()) return;
    zipPickerState = {label:zipPicker.textContent, status:status.textContent};
    selecting = true;
    zipPicker.textContent = "ZIPを読み込み中…";
    status.textContent = "ZIPファイルを選択してください。大きなZIPでは、選択後に端末から読み込めるようになるまで時間がかかることがあります。";
    onBusy(true);
    updateControls();
    try {
      // Open the native picker within the original user gesture on mobile browsers.
      zip.click();
    } catch (error) {
      finishZipPicker();
      status.textContent = "ZIPファイルを選択できませんでした。もう一度お試しください。";
      onFailure(error, {cancelled:false, blocked:false, source:"zip"});
    }
  });
  zip.addEventListener("cancel", finishZipPicker);
  folderPicker.addEventListener("click", async () => {
    if (selecting || !canSelect()) return;
    if (directoryInput) { folder.click(); return; }
    let directory;
    selecting = true;
    updateControls();
    try { directory = await window.showDirectoryPicker({mode:"read"}); }
    catch (error) { if (error.name !== "AbortError") status.textContent = error.message; }
    finally { selecting = false; updateControls(); }
    if (directory) await start({kind:"folder", directory});
  });
  for (const [kind, input] of [["file", files], ["folder", folder], ["zip", zip]]) {
    input.addEventListener("change", () => {
      const selected = [...input.files];
      input.value = "";
      if (kind === "zip") finishZipPicker();
      if (selected.length) void start({kind, files:selected});
    });
  }
  updateControls();
  return {
    get busy() { return busy || selecting; },
    get blocked() { return blocked; },
    cancel() { if (busy && !controller.signal.aborted) cancel.onclick(); },
    discardUnconfirmed() {
      if (busy && save.onclick && !controller.signal.aborted) cancel.onclick();
    },
    invalidate() { unavailable = true; updateControls(); },
    reset() {
      if (busy || blocked || selecting) return;
      unavailable = false;
      updateControls();
      entries = [];
      render();
      describeSelection(false);
      status.textContent = "お持ちのゲーム素材を選んでください。";
    },
  };
}
