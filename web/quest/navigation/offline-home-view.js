import {boundary} from "../../shared/io.js";
import {OFFLINE_SAVE_CHANNEL} from "../../data/storage/offline-store.js";

function renderList(root, title, values, describe, icon) {
  const section = document.createElement("section");
  const heading = document.createElement("h3");
  heading.textContent = title;
  const list = document.createElement("ul");
  for (const value of values) {
    const item = document.createElement("li");
    item.textContent = describe(value);
    list.append(item);
    if (icon) void icon(item, value.item_id);
  }
  if (!values.length) {
    const empty = document.createElement("li");
    empty.textContent = "記録はありません。";
    list.append(empty);
  }
  section.append(heading, list);
  root.append(section);
}

function resultText(record, itemLabel) {
  const identity = `Run ${record.quest_run_id}・Quest ${record.quest_id}`;
  if (record.outcome === "defeat") return `${identity}・敗北（Wave ${record.wave_index}）`;
  const state = record.reward_applied !== true ? "未受取"
    : record.reward_receipt_acknowledged === true ? "受取・確認済み" : "受取済み";
  const amount = ({item_id, count}) => `${itemLabel(item_id)} × ${count}`;
  const gold = record.gold_breakdown;
  const details = [
    ...record.fixed_rewards.map(reward => "固定報酬 " + amount(reward)),
    ...record.drops.map(reward => "ドロップ " + amount(reward)),
    ...(record.gold_reward ? [amount(record.gold_reward)] : []),
    ...(gold ? [`Gold内訳（敵 ${gold.enemy}／固定 ${gold.fixed}／ドロップ ${gold.drop}）`] : []),
    ...Object.entries(record.episode_pt_by_character_id ?? {}).map(([id, points]) =>
      `Character ID ${id} Episode Pt ＋${points}`),
    ...(record.recovery_reductions?.items ?? []).map(({item_id, reduction}) =>
      `${itemLabel(item_id)} −${reduction}`),
    ...(record.recovery_reductions?.episode ?? []).map(({character_id, reduction}) =>
      `Character ID ${character_id} Episode Pt −${reduction}`),
  ];
  return [identity, state, ...details].join("・");
}

export function installOfflineHomeView(runtime, {current, itemIcon}) {
  const panel = document.querySelector("#offline-home-tools");
  const details = panel.querySelector("details");
  const status = panel.querySelector("[role=status]");
  const content = panel.querySelector("[data-home-progress]");
  let home = false;
  let request = 0;

  async function refresh() {
    if (!home || !current() || !details.open) return;
    const ticket = ++request;
    const assets = runtime.gameAssets;
    const revision = assets.questCatalogRevision;
    content.replaceChildren();
    status.textContent = "保存済みデータを確認しています。";
    const loaded = await boundary(() => assets.homeProgress());
    if (!home || !current() || !details.open || ticket !== request) return;
    if (assets !== runtime.gameAssets || revision !== assets.questCatalogRevision) return refresh();
    const result = loaded.ok ? loaded.value : loaded;
    if (!result.ok) { status.textContent = result.error; return; }
    if (!result.value) { status.textContent = "オフライン経済は未初期化です。"; return; }
    const {balances, episode, history, itemLabels} = result.value;
    status.textContent = "";
    renderList(content, "アイテム残高", balances, entry => `${entry.name}：${entry.amount}`, itemIcon);
    renderList(content, "Episode Pt", episode, entry =>
      `${entry.name ? `${entry.name} / ID ${entry.character_id}` : `Character ID ${entry.character_id}`}：${entry.points}`);
    renderList(content, "クエスト履歴", history, record => resultText(record, id => itemLabels[id]));
  }

  const foreground = () => { if (!document.hidden) void refresh(); };
  document.addEventListener("visibilitychange", foreground);
  const saveChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel(OFFLINE_SAVE_CHANNEL) : null;
  if (saveChannel) saveChannel.onmessage = foreground;
  details.ontoggle = () => {
    if (details.open) return refresh();
    request++;
  };
  return {
    refresh,
    setScene(name) {
      request++;
      home = name === "user/home";
      panel.hidden = !home;
      details.open = false;
      content.replaceChildren();
    },
    dispose() {
      this.setScene(null);
      document.removeEventListener("visibilitychange", foreground);
      saveChannel?.close();
      details.ontoggle = null;
    },
  };
}
