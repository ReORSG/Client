import {generation, guardedWrite, verifyLocalOperationSession} from "../data/storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../data/storage/settings-file.js";
import {reportError} from "../shared/error-log.js";
import {boundary} from "../shared/io.js";
import {storageError} from "../shared/user-error.js";
import {isRustCoreReady, rustCore} from "../shared/rust-core.js";

const filename = "audio_volumes.yaml";
const legacyFilename = "audio_volumes.json";
const kinds = ["bgm", "se", "voice"];
const DEFAULT_VOLUME_PERCENT = 100;

function parseVolumes(text) {
  // Recovery settings can read saved values before the WASM core is available.
  if (!isRustCoreReady()) {
    const volumes = text.trimStart().startsWith("{") ? JSON.parse(text) : parseBootstrapYaml(text);
    if (!volumes || Object.keys(volumes).length !== kinds.length ||
        kinds.some(kind => !Number.isInteger(volumes[kind]) || volumes[kind] < 0 || volumes[kind] > DEFAULT_VOLUME_PERCENT))
      throw new Error("音量設定の形式が不正です。");
    return volumes;
  }
  const result = JSON.parse(rustCore().parse_audio_volumes(text));
  if (result.error === "invalid_audio_settings_json") throw new SyntaxError("音量設定のJSONが不正です。");
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function parseBootstrapYaml(text) {
  const volumes = Object.create(null);
  let indent;
  for (const raw of text.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const spaces = /^ */.exec(raw)[0].length;
    indent ??= spaces;
    if (raw[spaces] === "\t" || indent !== spaces) throw new Error("音量設定の形式が不正です。");
    const match = /^(bgm|se|voice):[ \t]+(\+?\d+)(?:[ \t]+#.*)?$/.exec(line);
    if (!match || Object.hasOwn(volumes, match[1])) throw new Error("音量設定の形式が不正です。");
    volumes[match[1]] = Number(match[2]);
  }
  return {...volumes};
}

async function readVolumeSource() {
  const text = await readSettingText(filename);
  if (text !== null) return {name:filename, text};
  return {name:legacyFilename, text:await readSettingText(legacyFilename)};
}

export async function readAudioSettings() {
  try {
    const {text} = await readVolumeSource();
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
  let savedText;
  let savedName;
  let epoch;
  function applyVolumes(volumes) {
    for (const kind of kinds) {
      const value = volumes?.[kind] ?? DEFAULT_VOLUME_PERCENT;
      form.elements.namedItem(kind).value = value;
      audio?.setVolumePercent(kind, value);
    }
  }
  function restore() { applyVolumes(saved); }
  function discardDraft() {
    if (!saving && !loading && audio === getAudio()) restore();
  }
  const reset = form.querySelector("[data-audio-defaults]");
  if (reset) reset.onclick = () => {
    if (!saving && !loading && epoch !== undefined) applyVolumes(null);
  };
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
      const pendingText = kinds.map(kind => `${kind}: ${pending[kind]}\n`).join("");
      const result = await guardedWrite(epoch, async () => {
        const latest = await readVolumeSource();
        if (latest.text !== savedText || latest.name !== savedName) {
          const volumes = latest.text === null ? null : parseVolumes(latest.text);
          saved = volumes;
          savedText = latest.text;
          savedName = latest.name;
          return {conflict:true};
        }
        await verifyLocalOperationSession(true);
        await writeValidatedSetting(filename, "audio_volumes.pending.yaml", pendingText, parseVolumes,
          () => audio === getAudio());
        return {conflict:false};
      });
      if (result?.ok === false) {
        status.textContent = storageError(result,"AUDIO_SETTINGS_WRITE_FAILED","音量を保存できませんでした。");
        return;
      }
      if (result.conflict) {
        const latest = kinds.map(kind => `${kind.toUpperCase()} ${saved?.[kind] ?? DEFAULT_VOLUME_PERCENT}%`).join("・");
        status.textContent = `音量設定が変更されました（${latest}）。試行値を保存する場合は、もう一度「音量を保存」を押してください。`;
        return;
      }
      saved = pending;
      savedText = pendingText;
      savedName = filename;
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
        const read = await boundary(async () => {
          const {name, text} = await readVolumeSource();
          return {name, text, volumes:text === null ? null : parseVolumes(text)};
        });
        audio = nextAudio;
        saved = read.ok ? read.value.volumes : null;
        savedText = read.ok ? read.value.text : undefined;
        savedName = read.ok ? read.value.name : undefined;
        if (opened.ok && read.ok) epoch = opened.value;
        status.textContent = opened.ok && read.ok ? "" : storageError(opened.ok ? read : opened,"AUDIO_SETTINGS_READ_FAILED",
          "安全な保存を確認できないため、音量を変更できません。");
        restore();
      } finally {
        fieldset.disabled = epoch === undefined;
        loading = false;
      }
    },
  };
}
