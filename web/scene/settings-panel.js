import {installAudioSettings} from "../audio/audio-settings.js";
import {selectedClientBuild} from "../data/client-build/client-build-storage.js";
import {LocalDeletion} from "../data/local-deletion/local-deletion.js";
import {LocalDeletionUI} from "../data/local-deletion/local-deletion-ui.js";
import {boundary} from "../shared/io.js";
import {readAutoSaleLockRank, readOfflineOwnershipSettings, setAutoSaleLockRank, readLoadingSpriteSettings,
  setLoadingSpriteSelection} from "../economy/offline-economy.js";
import {enableOfflineStoryUnlock, hasBoundOperationSession, verifyLocalOperationSession} from "../data/storage/offline-store.js";

const ownershipModeLabels = Object.freeze({standard:"スタンダードモード",
  ur_ssr_complete:"UR・SSRコンプリートモード", full_complete:"フルコンプリートモード"});

function installStorySettings(dialog, readState) {
  const form = dialog.querySelector("#offline-story-settings");
  if (!form) return {load() {}, busy:false};
  const status = form.querySelector("[role=status]");
  const save = form.querySelector("button");
  const confirm = form.querySelector("input");
  const mode = form.querySelector("[data-ownership-mode]");
  const warning = form.querySelector("[data-story-unlock-warning]");
  let epoch, visit, saving = false;
  const current = (request, runtime) => visit === request && dialog.open &&
    readState().runtime === runtime && runtime?.active?.scene === "title";
  const render = (unlocked, available) => {
    warning.hidden = confirm.parentElement.hidden = save.hidden = unlocked || !available;
    if (unlocked) status.textContent = "ストーリー全開放済み";
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const runtime = readState().runtime;
    const request = visit;
    if (saving || epoch === undefined || !confirm.checked || !current(request, runtime)) return;
    const stillCurrent = () => current(request, runtime);
    saving = save.disabled = true;
    const result = await enableOfflineStoryUnlock(epoch, stillCurrent);
    saving = false;
    if (!stillCurrent()) return;
    if (result.ok) render(true, true);
    else { status.textContent = result.error; save.disabled = false; }
  };
  return {
    get busy() { return saving; },
    async load(visible) {
      const runtime = readState().runtime;
      const request = visit = Symbol();
      form.hidden = !visible;
      form.reset();
      save.disabled = true;
      epoch = undefined;
      status.textContent = "";
      mode.textContent = "";
      render(false, false);
      if (!visible) return;
      const result = await boundary(readOfflineOwnershipSettings);
      if (!current(request, runtime)) return;
      if (!result.ok) { status.textContent = result.error; return; }
      const {mode: selected, unlocked, generation} = result.value;
      mode.textContent = selected === null ? "所持モードは未確定です。" : ownershipModeLabels[selected];
      render(unlocked, selected !== null);
      if (selected === null || unlocked) return;
      epoch = generation;
      save.disabled = saving;
    },
  };
}

export function installSettingsPanel({assetSettings, openSettings, recovery, redownload, readState, loadDictionarySettings, beforeOpen}) {
  const storySettings = installStorySettings(assetSettings, readState);
  const loadingSettings = installLoadingSpriteSettings(assetSettings);
  let audioSettings;
  let cacheClearUI;
  const lockForm = assetSettings.querySelector("#auto-sale-lock-settings");
  let lockVisit;
  let savedRank;
  let savingRank = false;
  const lockRank = lockForm?.querySelector("select");
  const lockStatus = lockForm?.querySelector("[role=status]");
  const lockSave = lockForm?.querySelector("button");
  if (lockForm) lockForm.onsubmit = async event => {
    event.preventDefault();
    if (savingRank || savedRank === undefined) return;
    const visit = lockVisit;
    const current = () => lockVisit === visit && assetSettings.open && !lockForm.hidden;
    savingRank = lockSave.disabled = true;
    const result = await boundary(() => setAutoSaleLockRank(lockRank.value || null, savedRank, current));
    savingRank = false;
    if (!current()) return;
    lockSave.disabled = false;
    if (result.ok) savedRank = result.value;
    lockStatus.textContent = result.ok ? "自動ロック設定を保存しました。" : result.error;
  };

  async function loadSaleLockRank(visible) {
    if (!lockForm) return;
    const visit = lockVisit = Symbol();
    lockForm.hidden = !visible;
    savedRank = undefined;
    lockSave.disabled = true;
    lockStatus.textContent = "";
    if (!visible) return;
    const result = await boundary(readAutoSaleLockRank);
    if (lockVisit !== visit || !assetSettings.open) return;
    if (!result.ok) {
      lockStatus.textContent = result.error;
      return;
    }
    savedRank = result.value;
    lockRank.value = savedRank ?? "";
    lockSave.disabled = false;
  }

  function loadAudio(audio, form = document.querySelector("#audio-settings")) {
    audioSettings ??= installAudioSettings(form, assetSettings, () => readState().audio);
    return audioSettings.loadSaved(audio);
  }

  function showSettings() {
    const {runtime, view, audio, starting, questStartSettings} = readState();
    const title = runtime?.active?.scene === "title";
    if (starting || assetSettings.open || runtime?.loading || (!title && recovery.hidden)) return;
    view?.cancelPointer();
    const questSettings = document.querySelector("#quest-start-settings");
    questSettings.hidden = !questStartSettings;
    questSettings.open = false;
    const audioForm = document.querySelector("#audio-settings");
    const canSaveAudio = window.isSecureContext && navigator.storage?.getDirectory && navigator.locks;
    audioForm.hidden = !title && !canSaveAudio;
    document.querySelector("#settings-dictionary-update").hidden = !title;
    document.querySelector("#settings-dictionary-repair").hidden = !title && !selectedClientBuild();
    document.querySelector("#settings-distribution-repair").disabled = !title && (redownload.hidden || redownload.disabled);
    if (questStartSettings && !cacheClearUI) {
      const deletion = new LocalDeletion(() => {
        const {runtime, view} = readState();
        runtime?.questVoice?.stop();
        view?.assets.invalidateRuntimeAssets("local_cache_deleted");
        if (typeof BroadcastChannel !== "function") return;
        const channel = new BroadcastChannel("reorsg-local-deletion");
        channel.postMessage({changed:true});
        channel.close();
      });
      cacheClearUI = new LocalDeletionUI(deletion, {cacheOnly:true, onOpen:() => {
        if (audioSettings?.busy) return false;
        audioSettings?.discardDraft();
      }, onComplete:() => location.reload()});
    }
    if (cacheClearUI) cacheClearUI.button.hidden = !questStartSettings;
    assetSettings.showModal();
    void storySettings.load(title);
    void loadSaleLockRank(title);
    void loadingSettings.load(title);
    if (canSaveAudio) {
      void loadAudio(title ? audio : null, audioForm);
    }
    void loadDictionarySettings();
  }

  openSettings.addEventListener("click", async () => {
    const {runtime, starting} = readState();
    if (starting || assetSettings.open || runtime?.loading || runtime?.active?.scene !== "title") return;
    if (hasBoundOperationSession()) {
      const admitted = await boundary(() => verifyLocalOperationSession(true));
      if (!admitted.ok || readState().runtime !== runtime) return;
    }
    await beforeOpen?.();
    if (readState().runtime !== runtime || readState().starting || runtime.loading || runtime.active?.scene !== "title") return;
    showSettings();
  });
  document.querySelector("#recovery-open-settings").addEventListener("click", showSettings);
  document.querySelector("#settings-credits").addEventListener("click", () => {
    if (audioSettings?.busy) return;
    audioSettings?.discardDraft();
    document.querySelector("#credits").showModal();
  });
  assetSettings.addEventListener("cancel", event => event.preventDefault());
  return {
    loadAudio,
    discardAudioDraft() { audioSettings?.discardDraft(); },
    discardUnconfirmed() {
      audioSettings?.discardDraft();
      cacheClearUI?.discardUnconfirmed();
      if (!assetSettings.open) return;
      const {runtime, questStartSettings} = readState();
      const title = runtime?.active?.scene === "title";
      if (!storySettings.busy) void storySettings.load(title);
      if (!savingRank) void loadSaleLockRank(title);
      if (!loadingSettings.busy) void loadingSettings.load(title);
      if (questStartSettings?.panel.open && !questStartSettings.busy) void questStartSettings.load();
    },
    get busy() { return storySettings.busy || loadingSettings.busy || savingRank || audioSettings?.busy || readState().questStartSettings?.busy || cacheClearUI?.busy; },
  };
}

function installLoadingSpriteSettings(dialog) {
  const form = dialog.querySelector("#loading-sprite-settings");
  if (!form) return {load() {}, busy:false};
  const select = form.querySelector("select");
  const save = form.querySelector("button");
  const status = form.querySelector("[role=status]");
  let visit, previous, saving = false;
  form.onsubmit = async event => {
    event.preventDefault();
    const currentVisit = visit;
    const current = () => visit === currentVisit && dialog.open && !form.hidden;
    if (saving || !current()) return;
    saving = save.disabled = true;
    const result = await boundary(() => setLoadingSpriteSelection(select.value || null, previous, current));
    saving = false;
    if (!current()) return;
    save.disabled = false;
    if (result.ok) previous = result.value;
    status.textContent = result.ok ? "設定を保存しました。" : result.error;
  };
  return {
    get busy() { return saving; },
    async load(visible) {
      const currentVisit = visit = Symbol();
      form.hidden = true;
      save.disabled = true;
      status.textContent = "";
      if (!visible) return;
      const result = await boundary(readLoadingSpriteSettings);
      if (visit !== currentVisit || !dialog.open || !result.ok || !result.value.manual_allowed) return;
      previous = result.value.selection;
      select.value = previous ?? "";
      form.hidden = false;
      save.disabled = saving;
    },
  };
}
