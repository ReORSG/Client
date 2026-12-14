import {generation, guardedWrite} from "../data/storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../data/storage/settings-file.js";
import {reportError} from "../shared/error-log.js";
import {boundary} from "../shared/io.js";
import {storageError} from "../shared/user-error.js";
import {isRustCoreReady, rustCore} from "../shared/rust-core.js";

const filename = "audio_volumes.json";
const kinds = ["bgm", "se", "voice"];

function parseVolumes(text) {
  // Recovery settings can read saved values before the WASM core is available.
  if (!isRustCoreReady()) {
    const volumes = JSON.parse(text);
    if (!volumes || Object.keys(volumes).length !== kinds.length ||
        kinds.some(kind => !Number.isInteger(volumes[kind]) || volumes[kind] < 0 || volumes[kind] > 100))
      throw new Error("音量設定の形式が不正です。");
    return volumes;
  }
  const result = JSON.parse(rustCore().parse_audio_volumes(text));
  if (result.error === "invalid_audio_settings_json") throw new SyntaxError("音量設定のJSONが不正です。");
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readAudioSettings() {
  try {
    const text = await readSettingText(filename);
    if (text === null) return null;
    return parseVolumes(text);
  } catch (exception) {
    reportError("AUDIO_SETTINGS_READ_FAILED", {component:"audio", exception});
    return null;
  }
}

export function installAudioSettings(form, dialog, getAudio) {
  const fieldset = form.querySelector("fieldset");
  const status = form.querySelector('[role="status"]');
  let saving = false;
  let loading = false;
  let audio;
  let saved;
  let epoch;
  function restore() {
    for (const kind of kinds) {
      const value = saved?.[kind] ?? 100;
      form.elements.namedItem(kind).value = value;
      audio?.setVolumePercent(kind, value);
    }
  }
  function discardDraft() {
    if (!saving && !loading && audio === getAudio()) restore();
  }
  dialog.addEventListener("close", () => { if (!dialog.open) discardDraft(); });
  form.addEventListener("input", event => {
    const input = event.target;
    if (audio && kinds.includes(input.name)) audio.setVolumePercent(input.name, input.valueAsNumber);
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving || loading || epoch === undefined) return;
    saving = true;
    fieldset.disabled = true;
    try {
      const pending = Object.fromEntries(kinds.map(kind => [kind, form.elements.namedItem(kind).valueAsNumber]));
      const result = await guardedWrite(epoch, () => writeValidatedSetting(filename, "audio_volumes.pending.json",
        JSON.stringify(pending), parseVolumes));
      if (result?.ok === false) {
        status.textContent = storageError(result,"AUDIO_SETTINGS_WRITE_FAILED","音量を保存できませんでした。");
        return;
      }
      saved = pending;
      status.textContent = "音量を保存しました。";
    } catch (exception) {
      reportError("AUDIO_SETTINGS_WRITE_FAILED", {component:"audio", exception});
      status.textContent = "音量を保存できませんでした。";
    } finally {
      fieldset.disabled = false;
      saving = false;
      if (!dialog.open && audio === getAudio()) restore();
    }
  });
  return {
    get busy() { return saving || loading; },
    discardDraft,
    async loadSaved(nextAudio) {
      loading = true;
      fieldset.disabled = true;
      epoch = undefined;
      try {
        const opened = await boundary(generation);
        const volumes = await readAudioSettings();
        audio = nextAudio;
        saved = volumes;
        if (opened.ok) epoch = opened.value;
        status.textContent = opened.ok ? "" : storageError(opened,"AUDIO_SETTINGS_READ_FAILED",
          "安全な保存を確認できないため、音量を変更できません。");
        restore();
      } finally {
        fieldset.disabled = epoch === undefined;
        loading = false;
      }
    },
  };
}
