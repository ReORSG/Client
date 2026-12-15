import {installAudioSettings} from "../audio/audio-settings.js";
import {selectedClientBuild} from "../data/client-build/client-build-storage.js";
import {LocalDeletion} from "../data/local-deletion/local-deletion.js";
import {LocalDeletionUI} from "../data/local-deletion/local-deletion-ui.js";
import {boundary} from "../shared/io.js";
import {readAutoSaleLockRank, setAutoSaleLockRank} from "../economy/offline-economy.js";

export function installSettingsPanel({assetSettings, openSettings, recovery, redownload, readState, loadDictionarySettings}) {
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
    const {runtime, view, starting, questStartSettings} = readState();
    const title = runtime?.active?.scene === "title";
    if (starting || assetSettings.open || runtime?.loading || (!title && recovery.hidden)) return;
    view?.cancelPointer();
    document.querySelector("#display-model-settings").hidden = !title;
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
      cacheClearUI = new LocalDeletionUI(deletion, {cacheOnly:true, onComplete:() => location.reload()});
    }
    if (cacheClearUI) cacheClearUI.button.hidden = !questStartSettings;
    assetSettings.showModal();
    void loadSaleLockRank(title);
    if (!title && canSaveAudio) {
      void loadAudio(null, audioForm);
    }
    void loadDictionarySettings();
  }

  openSettings.addEventListener("click", showSettings);
  document.querySelector("#recovery-open-settings").addEventListener("click", showSettings);
  document.querySelector("#settings-credits").addEventListener("click", () => document.querySelector("#credits").showModal());
  assetSettings.addEventListener("cancel", event => event.preventDefault());
  return {
    loadAudio,
    discardAudioDraft() { audioSettings?.discardDraft(); },
    get busy() { return savingRank || audioSettings?.busy || readState().questStartSettings?.busy || cacheClearUI?.busy; },
  };
}
