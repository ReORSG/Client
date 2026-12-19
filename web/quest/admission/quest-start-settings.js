import {boundary} from "../../shared/io.js";
import {storageError} from "../../shared/user-error.js";
import {rustCore} from "../../shared/rust-core.js";
import {generation, guardedWrite, verifyLocalOperationSession} from "../../data/storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../../data/storage/settings-file.js";

const FILE = "quest_start.json";
const TEMPORARY = "quest_start.pending.json";

function settings(text, strict = false) {
  const result = JSON.parse(rustCore().quest_start_settings(text, strict));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readQuestStartSettings() {
  return settings(await readSettingText(FILE) ?? "");
}

export class QuestStartSettings {
  #saving = false;

  constructor(panel) {
    this.panel = panel;
    this.form = panel.querySelector("form");
    this.status = panel.querySelector('[role="status"]');
    this.submit = this.form.querySelector("button");
    panel.ontoggle = () => { if (panel.open) void this.load(); };
    this.form.onsubmit = event => {
      event.preventDefault();
      void this.save();
    };
  }

  async load() {
    if (this.#saving) return;
    this.submit.disabled = true;
    this.status.textContent = "";
    const result = await boundary(async () => {
      const epoch = await generation();
      const loaded = await readQuestStartSettings();
      return {epoch, loaded};
    });
    if (!result.ok) {
      this.status.textContent = storageError(result, "QUEST_SETTINGS_READ_FAILED",
        "クエストの設定を読み込めませんでした。");
      return;
    }
    this.epoch = result.value.epoch;
    this.form.elements.auto_mode.value = result.value.loaded.auto_mode;
    this.form.elements.speed_multiplier.value = String(result.value.loaded.speed_multiplier);
    this.submit.disabled = false;
  }

  async save() {
    if (this.submit.disabled) return;
    this.submit.disabled = true;
    this.#saving = true;
    const candidate = {schema_version:1, auto_mode:this.form.elements.auto_mode.value,
      speed_multiplier:Number(this.form.elements.speed_multiplier.value)};
    const result = await guardedWrite(this.epoch, async () => {
      const text = JSON.stringify(settings(JSON.stringify(candidate), true));
      await verifyLocalOperationSession(true);
      await writeValidatedSetting(FILE, TEMPORARY, text, saved => settings(saved, true));
    });
    this.status.textContent = result?.ok === false
      ? storageError(result, "QUEST_SETTINGS_SAVE_FAILED", "クエストの設定を保存できませんでした。")
      : "保存しました。";
    this.submit.disabled = false;
    this.#saving = false;
  }

  get busy() { return this.#saving; }
}
