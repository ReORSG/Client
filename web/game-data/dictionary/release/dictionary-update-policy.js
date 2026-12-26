import {assetPolicy, boundary, fail, fetchBytes, ok} from "../../../shared/io.js";
import {reportError} from "../../../shared/error-log.js";
import {ASSET_STORAGE_WRITE_LOCKS, guardedWrite, verifyLocalOperationSession, withLocks} from "../../../storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../../../storage/settings-file.js";

const overrideName = "config_cfg_override.yaml";
const operatorName = "operator_config.yaml";
const decoder = new TextDecoder("utf-8", {fatal:true});

function validated(method, text) {
  const result = assetPolicy(method, text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readDictionaryPolicy() {
  const [operator, override] = await Promise.all([readSettingText(operatorName), readOverride()]);
  const settings = operator === null ? null : validated("operatorDictionarySettings", operator);
  return {
    operator:settings?.update_asset_dictionary ?? null,
    automatic:override.update_asset_dictionary ?? true,
    autoUpdate:override.auto_update ?? settings?.auto_update_default ?? false,
    autoUpdateDefault:settings?.auto_update_default ?? null,
  };
}

async function readOverride() {
  const override = await readSettingText(overrideName);
  return override === null ? {} : validated("dictionaryUpdateSettings", override);
}

export async function automaticUpdatesEnabled() {
  const result = await boundary(readDictionaryPolicy);
  if (!result.ok) reportError("ASSET_SETTINGS_READ_FAILED", {
    component:"distribution", operation:"read_automatic_update_settings", exception:result.exception,
    detail:{path:"settings/config_cfg_override.yaml"},
  });
  return result.ok && result.value.autoUpdate;
}

export async function readDictionaryUpdatePreference() {
  return (await readOverride()).update_asset_dictionary ?? true;
}

export async function fetchDictionaryPolicy(signal) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes("config.cfg", {updatePolicy:true, limit:limit.value, signal});
  if (!received.ok) return received;
  const decoded = await boundary(() => decoder.decode(received.value));
  if (!decoded.ok) return Object.assign(decoded, {path:received.path, diagnostic:"invalid_operator_policy"});
  const text = decoded.value;
  const parsed = assetPolicy("operatorDictionarySettings", text);
  if (!parsed.ok) return {...fail("運営の辞書更新設定が不正です。"), path:received.path,
    diagnostic:"invalid_operator_policy"};
  return ok({enabled:parsed.value.update_asset_dictionary, text});
}

export function saveOperatorPolicy(text, {locked = false} = {}) {
  const save = () => writeValidatedSetting(operatorName, "operator_config.pending.yaml", text,
    saved => validated("operatorDictionarySettings", saved));
  return locked ? save() : withLocks(ASSET_STORAGE_WRITE_LOCKS, save);
}

export function saveDictionaryUpdatePreference(automatic, epoch) {
  if (typeof automatic !== "boolean") throw new TypeError("Invalid dictionary update preference");
  return saveUpdatePreference("update_asset_dictionary", automatic, epoch);
}

export function saveAutomaticUpdatePreference(value, epoch) {
  if (value !== undefined && typeof value !== "boolean") throw new TypeError("Invalid update preference");
  return saveUpdatePreference("auto_update", value, epoch).then(saved => {
    if (saved.ok && typeof BroadcastChannel === "function") {
      const changes = new BroadcastChannel("reorsg-update-settings");
      changes.postMessage("changed");
      changes.close();
    }
    return saved;
  });
}

function saveUpdatePreference(key, value, epoch) {
  return guardedWrite(epoch, async () => {
    const override = await readOverride();
    if (value === undefined) delete override[key];
    else override[key] = value;
    const text = Object.entries(override).map(([name, flag]) => `${name}: ${flag}\n`).join("");
    await verifyLocalOperationSession(true);
    await writeValidatedSetting(overrideName, "config_cfg_override.pending.yaml",
      text, saved => validated("dictionaryUpdateSettings", saved));
    return ok(null);
  });
}
