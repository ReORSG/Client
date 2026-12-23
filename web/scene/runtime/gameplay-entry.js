import {boundary, fail, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";

export const onlineFormationEntryMessages = {
  ONLINE_FORMATION_LOGIN_REQUIRED: "この編成を開くにはログインが必要です。",
  ONLINE_FORMATION_CONNECTION_REQUIRED: "この編成を開くにはサーバーに接続できる状態が必要です。",
};

export function checkOnlineFormationEntry(name, session) {
  if (typeof name !== "string") return ok(null);
  const code = rustCore().online_formation_entry_block(name, Boolean(session?.connected),
    globalThis.navigator?.onLine !== false);
  return code ? {...fail(onlineFormationEntryMessages[code]), code} : ok(null);
}

export function installGameplayEntry(view, sceneAssets, gameAssets, readSession) {
  view.checkEntry = (name, signal) => checkGameplayEntry(name, sceneAssets, gameAssets, readSession(), signal);
  const currentTicket = view.isCurrent;
  view.isCurrent = ticket => currentTicket(ticket) && checkOnlineFormationEntry(ticket.name, readSession()).ok;
}

export async function checkGameplayEntry(name, sceneAssets, gameAssets, session, signal) {
  signal?.throwIfAborted();
  if (name === "title") return ok(null);
  const online = checkOnlineFormationEntry(name, session);
  if (!online.ok) return online;
  if (typeof navigator.locks?.request !== "function")
    return {...fail("このブラウザーでは素材データの排他確認を利用できません。"), code:"STORAGE_LOCK_UNAVAILABLE"};
  const lockOptions = signal ? {mode:"shared", signal} : {mode:"shared", ifAvailable:true};
  const checked = await boundary(() => navigator.locks.request("asset-storage-io", lockOptions, async lock => {
    signal?.throwIfAborted();
    if (!lock) return {...fail("素材データを使用する別の処理が実行中です。"), code:"STORAGE_BUSY",
      logContext:{stage:"check_scene_entry", storage_lock:"asset-storage-io"}};
    await requireSettledAssetOperations();
    signal?.throwIfAborted();
    const dictionaries = await boundary(() => sceneAssets.prepareDictionaries());
    signal?.throwIfAborted();
    if (!dictionaries.ok) {
      const generationChanged = dictionaries.reason === "dictionary_generation_changed";
      return {...dictionaries, exception:dictionaries.exception, path:dictionaries.exception?.assetPath,
        diagnostic:dictionaries.reason,
        code:generationChanged ? "STORAGE_BUSY" : dictionaries.code ?? "ASSET_DICTIONARY_UNAVAILABLE",
        dictionaryRepair:!generationChanged};
    }
    const fallback = await gameAssets.readCharacterFallbackImage({signal});
    if (!fallback.ok) return {...fallback, exception:fallback.exception, code:"CHARACTER_FALLBACK_LOAD_FAILED"};
    fallback.value.close();
    signal?.throwIfAborted();
    return ok(null);
  }));
  return checked.ok ? checked.value : Object.assign(checked, {
    code:checked.code ?? "SCENE_ENTRY_STORAGE_FAILED",
    diagnostic:checked.reason ?? "gameplay_storage_check_failed",
  });
}
