import {boundary, fail, ok} from "../../shared/io.js";
import {storageError, userError} from "../../shared/user-error.js";
import {reportError} from "../../shared/error-log.js";
import {updateQuestReward} from "../storage/quest-reward-storage.js";

function renderLines(list, lines) {
  list.replaceChildren(...lines.map(text => {
    const item = list.ownerDocument.createElement("li");
    item.textContent = typeof text === "string" ? text : text.text;
    return item;
  }));
}

export class QuestRewardView {
  #display = null;
  #result = null;
  #action = null;
  #labelsRequest = null;
  constructor(panel, itemLabel, onAcknowledged, characterChoices, returnHome, onReturned, itemIcon) {
    this.panel = panel;
    this.itemLabel = itemLabel;
    this.itemIcon = itemIcon;
    this.onAcknowledged = onAcknowledged;
    this.characterChoices = characterChoices;
    this.returnHome = returnHome;
    this.onReturned = onReturned;
    this.title = panel.querySelector("#offline-quest-reward-title");
    this.status = panel.querySelector("#offline-quest-reward-status");
    this.items = panel.querySelector("#offline-quest-reward-items");
    this.reductions = panel.querySelector("#offline-quest-reward-reductions");
    this.reductionList = panel.querySelector("#offline-quest-reward-reductions-list");
    this.button = panel.querySelector("#offline-quest-reward-action");
    this.home = returnHome ? panel.querySelector("#offline-quest-reward-home") : null;
    this.destroyed = false;
  }

  show(result) {
    if (this.destroyed) return;
    const display = Symbol();
    this.#display = display;
    this.button.disabled = false;
    this.button.onclick = this.#action = null;
    if (this.home) {
      this.home.hidden = true;
      this.home.disabled = false;
      this.home.onclick = null;
    }
    this.panel.hidden = result?.reward_applied !== true || result.reward_receipt_acknowledged === true;
    this.#result = this.panel.hidden ? null : result;
    if (this.panel.hidden) return;
    this.title.textContent = typeof result.quest_name === "string" && result.quest_name.trim()
      ? result.quest_name : Number.isInteger(result.quest_id) ? `Quest ID ${result.quest_id}` : "Quest 報酬";
    this.status.textContent = "受取済み";
    this.button.textContent = "閉じる";
    if (result.checkpointCleanupError) {
      this.status.textContent = userError("QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED",
        "報酬は受取済みです。再開データを削除できませんでした。", result.checkpointCleanupError,
        {record:result.checkpointCleanupReported !== true});
    }
    if (result.questCleanupError)
      this.status.textContent += " 保存処理の終了を確認できませんでした。";
    this.refreshItems();
    let acknowledged = false;
    let readOnly = false;
    this.#action = async transition => {
      if (readOnly || this.button.disabled) return fail("現在は報酬を操作できません。");
      const current = () => !this.destroyed && this.#display === display;
      this.button.disabled = true;
      if (this.home) this.home.disabled = true;
      try {
        if (acknowledged) {
          return await this.#leaveAcknowledged(current, transition);
        }
        const saved = await boundary(() => this.apply(result.quest_run_id, true, current, result.saveGeneration));
        const outcome = saved.ok ? saved.value : saved;
        if (!current()) return outcome;
        if (outcome.kind === "read_only_recovery") {
          readOnly = true;
          this.status.textContent = userError("QUEST_REWARD_READ_ONLY_RECOVERY",
            "報酬を安全に受け取れない保存状態です。報酬明細は閲覧できます。", outcome.error);
        } else if (!outcome.ok) {
          this.status.textContent = storageError(outcome, "QUEST_REWARD_ACKNOWLEDGE_FAILED", "報酬の確認を保存できませんでした。");
        }
        if (outcome.ok) {
          acknowledged = true;
          this.#result = {...result, ...outcome.value, return_context:outcome.value?.return_context,
            questCleanupError:outcome.value?.questCleanupError,
            checkpointCleanupError:outcome.value?.checkpointCleanupError};
          if (outcome.value?.questCleanupError) {
            this.status.textContent = "報酬の確認は保存済みです。保存処理の終了を確認できませんでした。";
            this.button.textContent = "クエスト選択へ戻る";
            return ok(null);
          }
          return await this.#leaveAcknowledged(current, transition);
        }
        return outcome;
      } finally {
        if (current()) {
          this.button.disabled = readOnly;
          if (this.home) this.home.disabled = false;
        }
      }
    };
    this.button.onclick = () => this.#action?.();
  }

  get visible() { return this.#action !== null && !this.destroyed; }
  close(transition) {
    return this.visible && this.#result.reward_applied === true
      ? this.#action(transition) : fail("報酬を受け取ってから閉じてください。");
  }

  async #leaveAcknowledged(current, transition) {
    const result = this.#result;
    const left = await boundary(() => transition
      ? transition(["quest/quest_select"]) : this.onAcknowledged());
    const outcome = left.ok ? left.value : left;
    await this.#finishReturn(outcome, result);
    if (!current()) return outcome;
    if (outcome.ok) {
      if (!transition || outcome.value !== null) this.show(null);
    }
    else {
      this.status.textContent = storageError(outcome, "QUEST_REWARD_RETURN_FAILED",
        "報酬の確認は保存済みです。クエスト選択に戻れませんでした。");
      this.button.textContent = "クエスト選択へ戻る";
      if (this.home) {
        this.home.hidden = false;
        this.home.onclick = () => this.#leaveForHome(current);
      }
    }
    return outcome;
  }

  async #leaveForHome(current) {
    if (!current() || this.button.disabled) return;
    const result = this.#result;
    this.button.disabled = this.home.disabled = true;
    const returned = await boundary(() => this.returnHome());
    const outcome = returned.ok ? returned.value : returned;
    await this.#finishReturn(outcome, result);
    if (!current()) return;
    if (outcome.ok) this.show(null);
    else {
      this.status.textContent = storageError(outcome, "QUEST_REWARD_RETURN_FAILED",
        "報酬の確認は保存済みです。ホームに戻れませんでした。");
      this.button.disabled = this.home.disabled = false;
    }
  }

  async #finishReturn(outcome, result) {
    if (!outcome.ok || outcome.value == null || result.questCleanupError || result.checkpointCleanupError ||
        !this.onReturned) return;
    const cleaned = await boundary(() => this.onReturned(result));
    if (!cleaned.ok) reportError("STORY_RETURN_RECOVERY_FAILED", {
      component:"quest", operation:"clear_acknowledged_story_return", exception:cleaned.exception,
      detail:{quest_id:result.quest_id, run_id:result.quest_run_id},
    });
  }

  refreshItems() {
    const result = this.#result;
    if (this.destroyed || !result) return;
    this.#renderItems(result, new Map());
    if (!this.characterChoices || !Object.keys(result.episode_summary ?? {}).length) return;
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
    for (const reward of result.fixed_rewards ?? []) items.push({text:`固定報酬 ${label(reward)}`, id:reward.item_id});
    for (const reward of result.drops ?? []) items.push({text:`ドロップ ${label(reward)}`, id:reward.item_id});
    if (result.gold_reward) items.push({text:label(result.gold_reward), id:result.gold_reward.item_id});
    const episode = new Map(Object.entries(result.episode_summary ?? {}));
    const savedOrder = Array.isArray(result.episode_participant_order) ? result.episode_participant_order : [];
    const order = new Set([...savedOrder.map(String), ...episode.keys()]);
    for (const id of order) {
      const summary = episode.get(id);
      if (!summary) continue;
      const {points, level} = summary;
      items.push(`${labels.get(Number(id)) || `Character ID ${id}`} の Episode Pt ${points} ／ EpLv ${level}`);
    }
    if (result.episode_display_issue === "missing_participants")
      items.push("参加者の保存情報がないため、確定したEpisode Ptのみ表示します。");
    if (result.episode_display_issue === "invalid_participants")
      items.push("参加者の保存情報に不正な値があるため、確認できたEpisode Ptのみ表示します。");
    if (result.episode_display_issue === "missing_episode_totals")
      items.push("累計の保存情報がないため、Episode PtとEpLvを表示できません。");
    if (result.episode_display_issue === "invalid_episode_totals")
      items.push("累計の保存情報に不正な値があるため、確認できたEpisode PtとEpLvのみ表示します。");
    if (result.episode_display_issue === "episode_participant_limit_exceeded")
      items.push("参加者の保存情報が上限を超えているため、Episode PtとEpLvを表示できません。");
    renderLines(this.items, items);
    if (this.itemIcon) items.forEach((item, index) => {
      if (typeof item !== "string") void this.itemIcon(this.items.children[index], item.id);
    });
    const reductions = result.reward_applied === true ? result.recovery_reductions : null;
    const changes = [
      ...(reductions?.items ?? []).map(({item_id,reduction}) => `${this.itemLabel(item_id)} −${reduction}`),
      ...(reductions?.episode ?? []).map(({character_id,reduction}) =>
        `Character ID ${character_id} の Episode Pt −${reduction}`),
    ];
    this.reductions.hidden = changes.length === 0;
    renderLines(this.reductionList, changes);
  }

  async apply(runId, received, current, expectedGeneration) {
    const result = await updateQuestReward(runId, received, null, current, expectedGeneration);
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
    return updateQuestReward(runId, false, plan, current, expectedGeneration);
  }

  destroy() {
    this.destroyed = true;
    this.panel.hidden = true;
    this.button.disabled = false;
    this.button.onclick = null;
    if (this.home) this.home.onclick = null;
    this.#action = null;
  }
}
