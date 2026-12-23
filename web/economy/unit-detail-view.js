import {boundary, fail} from "../shared/io.js";
import {setLeader, setOwnedSaleLocks, setQuestHelper} from "./offline-economy.js";
import {CHARACTER_LIST_SCENE} from "./character-list-scene.js";

export function createUnitDetailView(runtime, {gameAssets, sceneAssets, sceneVersion, isCurrentRuntime, showError}) {
  let unitSelection = null;
  let unitDetail = null;
  const detailPanel = document.querySelector("#offline-unit-detail");
  const detailCard = detailPanel.querySelector("canvas");
  const detailLock = detailPanel.querySelector("[data-unit-sale-lock]");
  const detailHelper = detailPanel.querySelector("[data-unit-quest-helper]");
  const detailLeader = detailPanel.querySelector("[data-unit-leader]");
  const renderDetailLock = locked => {
    detailLock.textContent = locked ? "売却ロックを解除" : "売却ロックを設定";
    detailLock.setAttribute("aria-pressed", String(locked));
  };
  detailLock.onclick = async () => {
    const detail = unitDetail;
    const current = () => isCurrentRuntime() && unitDetail === detail && runtime.active?.scene === "unit_detail";
    if (!detail || !current()) return;
    detailLock.disabled = true;
    const {owned_instance_id, character_id} = detail.owned;
    const result = await boundary(() => setOwnedSaleLocks([{owned_instance_id, character_id, locked:detail.sale_locked}],
      !detail.sale_locked, detail.inventory_revision, current));
    if (!current()) return;
    detailLock.disabled = false;
    if (!result.ok) {
      showError(result.error, "売却ロックを更新できませんでした。");
      return;
    }
    detail.sale_locked = result.value.locked;
    detail.inventory_revision = result.value.inventory_revision;
    renderDetailLock(detail.sale_locked);
  };
  const renderDetailHelper = detail => {
    const selected = detail.quest_helper?.owned_instance_id === detail.owned.owned_instance_id;
    detailHelper.textContent = selected ? "助っ人設定中" : "助っ人に設定";
    detailHelper.setAttribute("aria-pressed", String(selected));
    detailHelper.disabled = selected || !detail.quest_helper;
  };
  detailHelper.onclick = async () => {
    const detail = unitDetail;
    const current = () => isCurrentRuntime() && unitDetail === detail && runtime.active?.scene === "unit_detail";
    if (!detail || !current() || detailHelper.disabled) return;
    detailHelper.disabled = true;
    const {owned_instance_id, character_id} = detail.owned;
    const result = await boundary(() => setQuestHelper({owned_instance_id, character_id},
      detail.quest_helper, detail.inventory_revision, current));
    if (!current()) return;
    if (result.ok) detail.quest_helper = result.value;
    else showError(result.error, "助っ人を設定できませんでした。");
    renderDetailHelper(detail);
  };
  const renderDetailLeader = detail => {
    const selected = detail.leader?.owned_instance_id === detail.owned.owned_instance_id;
    detailLeader.textContent = selected ? "リーダー任命中" : "リーダーに任命";
    detailLeader.setAttribute("aria-pressed", String(selected));
    detailLeader.disabled = selected || !detail.leader;
  };
  detailLeader.onclick = async () => {
    const detail = unitDetail;
    const current = () => isCurrentRuntime() && unitDetail === detail && runtime.active?.scene === "unit_detail";
    if (!detail || !current() || detailLeader.disabled) return;
    detailLeader.disabled = true;
    const {owned_instance_id, character_id} = detail.owned;
    const result = await boundary(() => setLeader({owned_instance_id, character_id}, detail.leader, detail.inventory_revision, current));
    if (!current()) return;
    if (result.ok) detail.leader = result.value;
    else showError(result.error, "リーダーを任命できませんでした。");
    renderDetailLeader(detail);
  };
  async function showUnitCard(detail) {
    const resolved = await boundary(() => sceneAssets.ownedCharacterCard(detail.owned.character_id));
    const fallback = resolved.ok && resolved.value ? resolved : await gameAssets.readCharacterFallbackImage();
    if (!fallback.ok) return;
    const image = fallback.value;
    try {
      if (!isCurrentRuntime() || unitDetail !== detail || detailPanel.hidden) return;
      const context = detailCard.getContext("2d");
      if (!context) return;
      // The thumbnail fits proportionally: scale = min(canvas width / image width, canvas height / image height).
      const scale = Math.min(detailCard.width / image.width, detailCard.height / image.height);
      const width = image.width * scale;
      const height = image.height * scale;
      context.clearRect(0, 0, detailCard.width, detailCard.height);
      context.drawImage(image, (detailCard.width - width) / 2, (detailCard.height - height) / 2, width, height);
      detailCard.hidden = false;
    } finally {
      image.close?.();
    }
  }
  document.querySelector("#offline-unit-detail-back").onclick = async () => {
    if (runtime.active?.scene !== "unit_detail" || !isCurrentRuntime()) return;
    const returned = await runtime.popScene(sceneVersion, sceneAssets.dictionaryGenerationId);
    if (!returned.ok && isCurrentRuntime()) showError(returned.error, "一覧へ戻れませんでした。");
  };
  return {
    async checkEntry(signal) {
      const selection = unitSelection;
      if (!selection || runtime.active?.scene !== CHARACTER_LIST_SCENE)
        return fail("一覧で選択した所持個体を確認できません。");
      const [detail, rarity] = await Promise.all([
        gameAssets.ownedDetail(selection),
        gameAssets.characterRarity(selection.character_id, sceneAssets),
      ]);
      signal?.throwIfAborted();
      if (unitSelection !== selection) return fail("選択した所持個体が変更されました。");
      if (detail.ok) unitDetail = {...detail.value, rarity};
      return detail;
    },
    async select(selection) {
      if (!isCurrentRuntime() || runtime.active?.scene !== CHARACTER_LIST_SCENE || runtime.loading || unitSelection) return;
      unitSelection = selection;
      try {
        const opened = await runtime.transition("unit_detail", sceneVersion, sceneAssets.dictionaryGenerationId);
        if (!opened.ok && isCurrentRuntime()) showError(opened.error, "キャラクター詳細を開けませんでした。");
      } finally {
        unitSelection = null;
        if (runtime.active?.scene !== "unit_detail") unitDetail = null;
      }
    },
    commit(name) {
      detailPanel.hidden = name !== "unit_detail" || unitDetail === null;
      detailCard.hidden = true;
      if (!detailPanel.hidden) {
        detailLock.disabled = false;
        renderDetailLock(unitDetail.sale_locked);
        renderDetailHelper(unitDetail);
        renderDetailLeader(unitDetail);
        const {owned, master, name, episode_pt, episode_level, rarity} = unitDetail;
        const identity = `${name ?? "Character"} ID ${owned.character_id}・所持個体 ${owned.owned_instance_id}`;
        const stats = master ? `属性 ${master.attribute}・BP ${master.bp}・HP ${master.hp}・攻撃 ${master.attack}・防御 ${master.defense}・速度 ${master.speed}`
          : "Master未収録";
        const rank = ["NORMAL", "RARE", "SUPER RARE", "SUPER SUPER RARE", "ULTRA RARE"][rarity];
        detailPanel.querySelector("[data-unit-detail-status]").textContent =
          `${identity}・Lv ${owned.level}・限界突破 ${owned.limit_break}・EpLv ${episode_level}（${episode_pt} Pt）・${stats}${rank ? "・" + rank : ""}`;
        const icons = detailPanel.querySelector("[data-unit-detail-icons]");
        icons.replaceChildren();
        for (const filename of unitDetail.icon_filenames ?? []) {
          const slot = document.createElement("span");
          icons.append(slot);
          void sceneAssets.prependItemIcon(slot, filename);
        }
        void showUnitCard(unitDetail).catch(error => {
          if (isCurrentRuntime() && runtime.active?.scene === "unit_detail")
            showError(error.message, "キャラクター画像を表示できませんでした。");
        });
      } else {
        unitDetail = null;
      }
    },
  };
}
