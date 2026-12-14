import {boundary, fail} from "../../shared/io.js";
import {storageError} from "../../shared/user-error.js";

export class QuestDefeatView {
  #choice = null;
  #busy = false;
  #deleted = false;
  #paidContinuePending = false;

  constructor(panel, leave) {
    this.panel = panel;
    this.leave = leave;
    this.status = panel.querySelector("[role=status]");
    this.retry = panel.querySelector("#offline-quest-defeat-retry");
    this.decline = panel.querySelector("#offline-quest-defeat-decline");
    this.retry.onclick = () => this.chooseRetry();
    this.decline.onclick = () => this.close();
  }

  show(choices) {
    this.#choice = choices;
    this.#busy = false;
    this.#deleted = false;
    this.#paidContinuePending = false;
    this.panel.hidden = choices === null;
    this.status.textContent = "";
    this.retry.disabled = this.decline.disabled = false;
  }

  chooseRetry(transition) { return this.#choose(true, transition); }
  close(transition) { return this.#choose(false, transition); }

  async #choose(retry, transition) {
    const choices = this.#choice;
    if (!choices || this.#busy || (retry ? this.#deleted : this.#paidContinuePending))
      return fail("現在は敗北結果を操作できません。");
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
      this.retry.disabled = this.#deleted;
      this.decline.disabled = this.#paidContinuePending;
    }
    return result;
  }

  destroy() {
    this.show(null);
    this.retry.onclick = this.decline.onclick = null;
  }
}
