import {generation} from "../data/storage/offline-store.js";
import {installAssetImportUI} from "../shared/asset-import-ui.js";
import {boundary} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {bootstrapRecoveryUrl} from "../shared/distribution-url.js";

export function installSceneAssetImport({readState, canOpen, beforeSettings, retryTitle}) {
  const dialog = document.querySelector("#scene-asset-import");
  const launch = document.querySelector("#scene-import-assets");
  const settings = document.querySelector("#settings-import-assets");
  const startupLink = document.querySelector("#startup-asset-import");
  const back = dialog.querySelector("#scene-import-return");
  const retry = dialog.querySelector("#scene-import-title-retry");
  const status = dialog.querySelector("#boot-asset-status");
  let missing, startupMissing, startupVerification, context, opening = false;

  const available = runtime => runtime && !runtime.loading && runtime.active?.scene !== "quest/quest_battle" &&
    (!runtime.questBattle || runtime.questBattle.completed);
  const current = () => {
    const {runtime, view, recoveryAssets, recoveryOpen} = readState();
    if (!context || context.invalid || !Number.isSafeInteger(context.epoch) || !dialog.open ||
        context.assets.dictionaryGenerationId !== context.dictionary) return false;
    if (context.startup) return !runtime && recoveryOpen && recoveryAssets === context.assets;
    return runtime === context.runtime && view === context.view && view.current === context.scene && available(runtime);
  };
  function requireTitle() {
    if (context) context.invalid = true;
    ui.invalidate();
    back.hidden = true;
    retry.hidden = false;
    status.textContent += "\nタイトルを再試行してください。";
  }
  async function verifyReturn() {
    if (!current()) return false;
    const checked = await boundary(generation);
    return current() && checked.ok && checked.value === context.epoch;
  }

  const ui = installAssetImportUI(dialog, {
    canStart:current,
    async importSelection(selection, options) {
      if (!await verifyReturn()) {
        requireTitle();
        throw new Error("現在の画面または保存世代を確認できません。");
      }
      const selected = context;
      const {importRecoveryAssetSelection} = await import("../data/bootstrap-asset-import.js");
      if (!current() || context !== selected) throw new Error("取り込み操作が失効しました。");
      return importRecoveryAssetSelection(selection, {...options, runtimeAssets:selected.assets, expectedEpoch:selected.epoch});
    },
    async onComplete(entries, {signal, onProgress}) {
      if (!await verifyReturn()) { requireTitle(); return; }
      const {path, assets, startup, verify} = context;
      if (typeof verify === "function" || typeof path === "string") {
        onProgress("不足素材を再確認中", 0, 1);
        const checked = await boundary(() => verify ? verify(signal, onProgress) : assets.file(path, {signal}));
        signal.throwIfAborted();
        if (!current()) { requireTitle(); return; }
        const result = verify && checked.ok ? checked.value : checked;
        const saved = entries.filter(entry => ["new_saved", "overwritten"].includes(entry.status)).length;
        status.textContent = `保存できた素材 ${saved} 件。`;
        if (!result.ok) {
          context.path = result.path ?? result.exception?.assetPath ?? path;
          if (result.code === "ASSET_LOCAL_MISSING" || result.exception?.supportCode === "ASSET_LOCAL_MISSING")
            status.textContent += "\n不足分を追加してください。";
          else {
            status.textContent += "\n配布データまたは素材の参照を確認できません。";
            requireTitle();
          }
          return;
        }
        status.textContent += "\n不足していた素材を確認しました。";
      }
      if (startup) {
        retry.hidden = false;
        status.textContent += "\nタイトル再試行で残りの必要素材を確認します。";
      } else status.textContent += "\n元の画面へ戻り、操作をもう一度行ってください。";
    },
    onFailure(error, {cancelled, blocked}) {
      if (!cancelled) reportError(error.supportCode ?? "ASSET_IMPORT_FAILED", {component:"storage", operation:"import_assets", exception:error});
      if (blocked || !current()) requireTitle();
      else if (cancelled && context.startup) retry.hidden = false;
    },
    onBusy(busy) { back.disabled = retry.disabled = busy; },
  });

  async function openStartup() {
    if (opening || dialog.open || ui.busy || !canOpen()) return;
    const {recoveryAssets:assets, recoveryOpen} = readState();
    if (!assets || !recoveryOpen) return;
    opening = true;
    try {
      const epoch = await boundary(generation);
      const latest = readState();
      if (latest.recoveryAssets !== assets || !latest.recoveryOpen) return;
      context = {startup:true, assets, dictionary:assets.dictionaryGenerationId, epoch:epoch.value, path:startupMissing, verify:startupVerification};
      back.textContent = "戻る";
      back.hidden = false;
      retry.hidden = true;
      ui.reset();
      dialog.showModal();
      if (!epoch.ok || ui.blocked) requireTitle();
    } finally { opening = false; }
  }

  async function open(fromSettings) {
    if (opening || dialog.open || ui.busy || !canOpen() || (fromSettings && beforeSettings() === false)) return;
    const {runtime, view} = readState();
    if (fromSettings && !runtime) {
      if (startupMissing !== undefined && readState().recoveryAssets) await openStartup();
      else location.assign(bootstrapRecoveryUrl(location.href, "assets").href);
      return;
    }
    if (!view?.current || !available(runtime)) return;
    if (!fromSettings && (!missing || missing.runtime !== runtime || missing.scene !== view.current)) return;
    opening = true;
    const selectedScene = view.current;
    try {
      const epoch = await boundary(generation);
      const latest = readState();
      if (latest.runtime !== runtime || latest.view !== view || view.current !== selectedScene || !available(runtime)) return;
      context = {runtime, view, assets:view.assets, scene:selectedScene, dictionary:view.assets.dictionaryGenerationId,
        epoch:epoch.value, path:fromSettings ? null : missing?.path};
      view.cancelPointer();
      back.textContent = "元の画面へ戻る";
      back.hidden = false;
      retry.hidden = true;
      ui.reset();
      dialog.showModal();
      if (!epoch.ok || ui.blocked) requireTitle();
    } finally { opening = false; }
  }

  async function returnToScene() {
    if (ui.busy || ui.blocked) return;
    if (!await verifyReturn()) { requireTitle(); return; }
    dialog.close();
  }
  launch.addEventListener("click", () => void open(false));
  settings.addEventListener("click", () => void open(true));
  startupLink.addEventListener("click", event => {
    if (startupMissing === undefined || !readState().recoveryAssets) return;
    event.preventDefault();
    if (canOpen()) void openStartup();
  });
  back.onclick = returnToScene;
  retry.onclick = () => { if (!ui.busy) { dialog.close(); retryTitle(ui.blocked); } };
  dialog.addEventListener("cancel", event => { event.preventDefault(); void returnToScene(); });
  dialog.addEventListener("close", () => { context = null; });

  return {
    get busy() { return ui.busy || opening; },
    get open() { return dialog.open; },
    discardUnconfirmed() { ui.discardUnconfirmed(); },
    offer(path) {
      const {runtime, view} = readState();
      missing = path === undefined || !available(runtime) || !view?.current ? null : {runtime, scene:view.current, path};
      launch.hidden = !missing;
    },
    offerStartup(path, verify) { startupMissing = path; startupVerification = verify; },
    invalidate() {
      missing = null;
      startupMissing = undefined;
      startupVerification = undefined;
      launch.hidden = true;
      if (ui.busy) ui.cancel();
      else if (dialog.open) dialog.close();
    },
  };
}
