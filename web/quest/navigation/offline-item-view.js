import {boundary} from "../../shared/io.js";
import {OFFLINE_SAVE_CHANNEL} from "../../data/storage/offline-store.js";

export function installOfflineItemView(runtime, {current, itemIcon}) {
  const panel = document.querySelector("#offline-item-tools");
  const status = panel.querySelector("[role=status]");
  const content = panel.querySelector("[data-item-balances]");
  let visible = false;
  let request = 0;

  async function refresh() {
    if (!visible || !current()) return;
    const ticket = ++request;
    const assets = runtime.gameAssets;
    const revision = assets.questCatalogRevision;
    content.replaceChildren();
    status.textContent = "保存済みの残高を確認しています。";
    const loaded = await boundary(() => assets.itemInventory());
    if (!visible || !current() || ticket !== request) return;
    if (assets !== runtime.gameAssets || revision !== assets.questCatalogRevision) return refresh();
    const result = loaded.ok ? loaded.value : loaded;
    if (!result.ok) { status.textContent = result.error; return; }
    if (!result.value) { status.textContent = "オフライン経済は未初期化です。"; return; }
    status.textContent = "";
    for (const entry of result.value) {
      const item = document.createElement("li");
      item.textContent = `${entry.name}：${entry.amount}`;
      content.append(item);
      if (itemIcon) void itemIcon(item, entry.item_id);
    }
  }

  const foreground = () => { if (!document.hidden) void refresh(); };
  document.addEventListener("visibilitychange", foreground);
  const saveChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(OFFLINE_SAVE_CHANNEL) : null;
  if (saveChannel) saveChannel.onmessage = foreground;
  return {
    refresh,
    setScene(name) {
      request++;
      visible = name === "item_list";
      panel.hidden = !visible;
      content.replaceChildren();
      if (visible) return refresh();
    },
    dispose() {
      this.setScene(null);
      document.removeEventListener("visibilitychange", foreground);
      saveChannel?.close();
    },
  };
}
