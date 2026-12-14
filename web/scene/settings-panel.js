import {installAudioSettings} from "../audio/audio-settings.js";
import {selectedClientBuild} from "../data/client-build/client-build-storage.js";
import {LocalDeletion} from "../data/local-deletion/local-deletion.js";
import {LocalDeletionUI} from "../data/local-deletion/local-deletion-ui.js";

export function installSettingsPanel({assetSettings, openSettings, recovery, redownload, readState, loadDictionarySettings}) {
  let audioSettings;
  let cacheClearUI;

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
    get busy() { return audioSettings?.busy || readState().questStartSettings?.busy || cacheClearUI?.busy; },
  };
}
