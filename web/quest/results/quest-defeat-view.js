import {boundary, fail} from "../../shared/io.js";
import {storageError} from "../../shared/user-error.js";

const CONTINUE_SAINT_STONE_COST = 1;

export class QuestDefeatView {
  #choice = null;
  #busy = false;
  #deleted = false;
  #paidContinuePending = false;
  #insufficient = false;

  constructor(panel, leave, confirmRetreat = () => true) {
    this.panel = panel;
    this.leave = leave;
    this.confirmRetreat = confirmRetreat;
    this.status = panel.querySelector("[role=status]");
    this.retry = panel.querySelector("#offline-quest-defeat-retry");
    this.decline = panel.querySelector("#offline-quest-defeat-decline");
    this.retry.onclick = () => this.chooseRetry();
    this.decline.onclick = () => this.close();
  }

  show(choices, balance) {
    this.#choice = choices;
    this.#busy = false;
    this.#deleted = false;
    this.#paidContinuePending = false;
    this.#insufficient = choices !== null && balance < CONTINUE_SAINT_STONE_COST;
    this.panel.hidden = choices === null;
    const cost = `聖王石（所持 ${balance} 個、必要 ${CONTINUE_SAINT_STONE_COST} 個）`;
    this.status.textContent = balance === undefined ? "" :
      this.#insufficient ? `${cost}が不足しています。` : cost;
    this.decline.disabled = false;
    this.retry.disabled = this.#insufficient;
  }

  chooseRetry(transition) { return this.#choose(true, transition); }
  close(transition) { return this.#choose(false, transition); }

  async #choose(retry, transition) {
    const choices = this.#choice;
    if (!choices || this.#busy || (retry ? this.#deleted || this.#insufficient : this.#paidContinuePending))
      return fail("現在は敗北結果を操作できません。");
    if (!retry && !this.#deleted && !this.confirmRetreat()) return {ok:true, value:null, noRoute:true};
    this.#busy = true;
    this.retry.disabled = this.decline.disabled = true;
    const attempt = await boundary(async () => {
      if (retry) return choices.retry(transition);
      if (!this.#deleted) {
        const abandoned = await choices.decline();
        if (!abandoned.ok) return abandoned;
        if (this.#choice !== choices) return abandoned;
        this.#deleted = true;
      }
      return transition ? transition(["quest_select"]) : this.leave();
    });
    const result = attempt.ok ? attempt.value : attempt;
    if (this.#choice !== choices) return result;
    const noRoute = retry ? result.noRoute : transition && result.value === null;
    if (result.ok && !noRoute) this.show(null);
    else {
      this.panel.hidden = false;
      this.#paidContinuePending ||= result.paidContinuePending === true;
      if (!result.ok) this.status.textContent = result.code === "QUEST_START_REWARD_CAPACITY"
        ? storageError(result, result.code, result.error, result.capacity)
        : storageError(result, "QUEST_DEFEAT_ACTION_FAILED",
          result.paidContinuePending
            ? `コンティニューは支払い済みです。もう一度コンティニューを選ぶと保存を復旧します。 ${result.error}`
            : retry ? result.error : "クエスト選択に戻れませんでした。");
      this.#busy = false;
      this.retry.disabled = this.#deleted || this.#insufficient;
      this.decline.disabled = this.#paidContinuePending;
    }
    return result;
  }

  destroy() {
    this.show(null);
    this.retry.onclick = this.decline.onclick = null;
  }
}
