import {boundary, fail} from "../../shared/io.js";
import {storageError, userError} from "../../shared/user-error.js";
import {reportError} from "../../shared/error-log.js";
import {updateQuestReward} from "../storage/quest-reward-storage.js";

function renderLines(list, lines) {
  list.replaceChildren(...lines.map(text => {
    const item = list.ownerDocument.createElement("li");
    item.textContent = text;
    return item;
  }));
}

export class QuestRewardView {
  #display = null;
  #result = null;
  #action = null;
  #labelsRequest = null;
  constructor(panel, itemLabel, onAcknowledged, characterChoices) {
    this.panel = panel;
    this.itemLabel = itemLabel;
    this.onAcknowledged = onAcknowledged;
    this.characterChoices = characterChoices;
    this.status = panel.querySelector("#offline-quest-reward-status");
    this.items = panel.querySelector("#offline-quest-reward-items");
    this.reductions = panel.querySelector("#offline-quest-reward-reductions");
    this.reductionList = panel.querySelector("#offline-quest-reward-reductions-list");
    this.goldBreakdown = panel.querySelector("#offline-quest-gold-breakdown");
    this.button = panel.querySelector("#offline-quest-reward-action");
    this.destroyed = false;
  }

  show(result) {
    if (this.destroyed) return;
    const display = Symbol();
    this.#display = display;
    this.button.disabled = false;
    this.button.onclick = this.#action = null;
    this.panel.hidden = !result || result.reward_receipt_acknowledged === true;
    this.#result = this.panel.hidden ? null : result;
    if (this.panel.hidden) return;
    const received = result.reward_applied === true;
    this.status.textContent = received ? "受取済み" : "受取待ち";
    this.button.textContent = received ? "閉じる" : "受け取る";
    if (received && result.checkpointCleanupError) {
      this.status.textContent = userError("QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED",
        "報酬は受取済みです。再開データを削除できませんでした。", result.checkpointCleanupError);
    }
    this.refreshItems();
    let acknowledged = false;
    let readOnly = false;
    this.#action = async transition => {
      if (readOnly || this.button.disabled) return fail("現在は報酬を操作できません。");
      const current = () => !this.destroyed && this.#display === display;
      this.button.disabled = true;
      try {
        if (acknowledged) {
          return await this.#leaveAcknowledged(current, transition);
        }
        const saved = await boundary(() => this.apply(result.quest_run_id, received, current));
        const outcome = saved.ok ? saved.value : saved;
        if (!current()) return outcome;
        if (outcome.kind === "read_only_recovery") {
          readOnly = true;
          this.status.textContent = userError("QUEST_REWARD_READ_ONLY_RECOVERY",
            "報酬を安全に受け取れない保存状態です。報酬明細は閲覧できます。", outcome.error);
        } else if (outcome.code === "QUEST_REWARD_PLAN_CHANGED") {
          this.status.textContent = userError(outcome.code,
            "残高が変更されました。もう一度「受け取る」を選び、現在の内容を確認してください。", outcome.error);
        } else if (!outcome.ok && outcome.kind !== "capacity") {
          this.status.textContent = received
            ? storageError(outcome, "QUEST_REWARD_ACKNOWLEDGE_FAILED", "報酬の確認を保存できませんでした。")
            : storageError(outcome, "QUEST_REWARD_RECEIVE_FAILED", "クエストの報酬を受け取れませんでした。");
        }
        if (outcome.ok) {
          if (received) {
            acknowledged = true;
            return await this.#leaveAcknowledged(current, transition);
          } else {
            this.show(outcome.value);
          }
        }
        return outcome;
      } finally {
        if (current()) this.button.disabled = readOnly;
      }
    };
    this.button.onclick = () => this.#action?.();
  }

  get visible() { return this.#action !== null && !this.destroyed; }
  receive() {
    return this.visible && this.#result.reward_applied !== true
      ? this.#action() : fail("受け取れる報酬がありません。");
  }
  close(transition) {
    return this.visible && this.#result.reward_applied === true
      ? this.#action(transition) : fail("報酬を受け取ってから閉じてください。");
  }

  async #leaveAcknowledged(current, transition) {
    const left = await boundary(() => transition
      ? transition(["quest_select"]) : this.onAcknowledged());
    const outcome = left.ok ? left.value : left;
    if (!current()) return outcome;
    if (outcome.ok) {
      if (!transition || outcome.value !== null) this.show(null);
    }
    else {
      this.status.textContent = storageError(outcome, "QUEST_REWARD_RETURN_FAILED",
        "報酬の確認は保存済みです。クエスト選択に戻れませんでした。");
      this.button.textContent = "クエスト選択へ戻る";
    }
    return outcome;
  }

  refreshItems() {
    const result = this.#result;
    if (this.destroyed || !result) return;
    this.#renderItems(result, new Map());
    if (!this.characterChoices || !Object.keys(result.episode_pt_by_character_id ?? {}).length) return;
    const request = this.#labelsRequest = Symbol();
    void boundary(this.characterChoices).then(choices => {
      if (this.destroyed || this.#result !== result || this.#labelsRequest !== request) return;
      if (!choices.ok) {
        reportError("CHARACTER_NAME_COLLECTION_READ_FAILED", {
          component:"quest", operation:"label_quest_episode_rewards", exception:choices.exception,
        });
        return;
      }
      this.#renderItems(result, new Map(choices.value.map(({character_id, label}) => [character_id, label])));
    });
  }

  #renderItems(result, labels) {
    const items = [];
    const label = reward => `${this.itemLabel(reward.item_id)} × ${reward.count}`;
    for (const reward of result.fixed_rewards ?? []) items.push(`固定報酬 ${label(reward)}`);
    for (const reward of result.drops ?? []) items.push(`ドロップ ${label(reward)}`);
    const gold = result.gold_breakdown;
    const hasBreakdown = Boolean(result.gold_reward && gold);
    this.goldBreakdown.hidden = !hasBreakdown;
    if (hasBreakdown) {
      this.goldBreakdown.textContent = `補正前のゴールド　敵 ${gold.enemy} ／ 固定報酬 ${gold.fixed} ／ ドロップ ${gold.drop}`;
    }
    if (result.gold_reward) items.push(hasBreakdown
      ? `補正後の受取額　${label(result.gold_reward)}`
      : label(result.gold_reward));
    for (const [id, points] of Object.entries(result.episode_pt_by_character_id ?? {}))
      items.push(`${labels.get(Number(id)) || `Character ID ${id}`} の Episode Pt ＋${points}`);
    renderLines(this.items, items);
    const reductions = result.reward_applied === true ? result.recovery_reductions : null;
    const changes = [
      ...(reductions?.items ?? []).map(({item_id,reduction}) => `${this.itemLabel(item_id)} −${reduction}`),
      ...(reductions?.episode ?? []).map(({character_id,reduction}) =>
        `Character ID ${character_id} の Episode Pt −${reduction}`),
    ];
    this.reductions.hidden = changes.length === 0;
    renderLines(this.reductionList, changes);
  }

  async apply(runId, received, current) {
    const result = await updateQuestReward(runId, received, null, current);
    if (!current() || result.kind !== "capacity") return result;
    const {plan} = result;
    const changes = [
      ...plan.items.map(({item_id, before, reduction}) => `${this.itemLabel(item_id)}（残高 ${before}）を ${reduction} 減らす`),
      ...plan.episode.map(({character_id, before, reduction}) =>
        `Character ID ${character_id} の Episode Pt（累計 ${before}）: ${reduction} 減少`),
    ];
    this.status.textContent = userError("QUEST_REWARD_CAPACITY",
      "報酬を受け取るには、所持数の上限を超える分の調整が必要です。", result.error);
    const confirmation = ["次の数量を減らしてから報酬を受け取ります。この減少は元に戻せません。",
      ...changes].join("\n");
    if (!window.confirm(confirmation)) return result;
    return updateQuestReward(runId, false, plan, current);
  }

  destroy() {
    this.destroyed = true;
    this.panel.hidden = true;
    this.button.disabled = false;
    this.button.onclick = null;
    this.#action = null;
  }
}
