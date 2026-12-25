import {boundary, fail} from "../../shared/io.js";
import {storageError} from "../../shared/user-error.js";

export class QuestDefeatView {
  #choice = null;
  #busy = false;
  #deleted = false;
  #paidContinuePending = false;
  #continueBlocked = false;

  constructor(panel, leave, confirmRetreat = () => true, returnHome, onReturned) {
    this.panel = panel;
    this.leave = leave;
    this.confirmRetreat = confirmRetreat;
    this.returnHome = returnHome;
    this.onReturned = onReturned;
    this.status = panel.querySelector("[role=status]");
    this.retry = panel.querySelector("#offline-quest-defeat-retry");
    this.decline = panel.querySelector("#offline-quest-defeat-decline");
    this.home = returnHome ? panel.querySelector("#offline-quest-defeat-home") : null;
    this.retry.onclick = () => this.chooseRetry();
    this.decline.onclick = () => this.close();
    if (this.home) this.home.onclick = () => {
      if (this.#deleted && !this.home.hidden) return this.#choose(false, undefined, true);
    };
  }

  show(choices, quote) {
    this.#choice = choices;
    this.#busy = false;
    this.#deleted = false;
    this.#paidContinuePending = false;
    const insufficient = choices !== null && quote?.affordable === false && !quote.unavailable_reason;
    this.#continueBlocked = insufficient || Boolean(quote?.unavailable_reason);
    this.panel.hidden = choices === null;
    const cost = quote ? `聖王石（所持 ${quote.balance} 個、必要 ${quote.cost} 個）` : "";
    this.status.textContent = quote?.unavailable_reason ?? (insufficient ? `${cost}が不足しています。` : cost);
    this.decline.disabled = false;
    this.decline.textContent = "撤退";
    this.retry.disabled = this.#continueBlocked;
    if (this.home) {
      this.home.hidden = true;
      this.home.disabled = false;
    }
  }

  chooseRetry(transition) { return this.#choose(true, transition); }
  close(transition) { return this.#choose(false, transition); }

  async #choose(retry, transition, home = false) {
    const choices = this.#choice;
    if (!choices || this.#busy || (retry ? this.#deleted || this.#continueBlocked : this.#paidContinuePending))
      return fail("現在は敗北結果を操作できません。");
    if (!retry && !this.#deleted && !this.confirmRetreat()) return {ok:true, value:null, noRoute:true};
    this.#busy = true;
    this.retry.disabled = this.decline.disabled = true;
    if (this.home) this.home.disabled = true;
    const attempt = await boundary(async () => {
      if (retry) return choices.retry(transition);
      if (!this.#deleted) {
        const abandoned = await choices.decline();
        if (this.#choice !== choices) return abandoned;
        this.#deleted = abandoned.ok || abandoned.withdrawalCommitted === true;
        if (!abandoned.ok) return abandoned;
      }
      if (home) return this.returnHome();
      const returned = await (transition ? transition(["quest/quest_select"]) : this.leave());
      if (returned.ok && returned.value !== null) this.onReturned?.(choices.result);
      return returned;
    });
    const result = attempt.ok ? attempt.value : attempt;
    if (this.#choice !== choices) return result;
    const noRoute = retry ? result.noRoute : transition && result.value === null;
    if (result.ok && !noRoute) this.show(null);
    else {
      this.panel.hidden = false;
      this.#paidContinuePending ||= result.paidContinuePending === true;
      const returnFailure = home ? "撤退は完了しました。ホームに戻れませんでした。" : "クエスト選択に戻れませんでした。";
      if (!result.ok) this.status.textContent = result.code === "QUEST_START_REWARD_CAPACITY"
        ? storageError(result, result.code, result.error, result.capacity)
        : storageError(result, "QUEST_DEFEAT_ACTION_FAILED",
          result.paidContinuePending
            ? `コンティニューは支払い済みです。もう一度コンティニューを選ぶと保存を復旧します。 ${result.error}`
            : result.withdrawalCommitted
              ? "撤退は保存済みです。クエストの実行権を解放できたか確認できませんでした。"
              : retry ? result.error : returnFailure);
      this.#busy = false;
      this.retry.disabled = this.#deleted || this.#continueBlocked;
      this.decline.disabled = this.#paidContinuePending;
      if (this.#deleted) {
        this.decline.textContent = "クエスト選択へ戻る";
        if (this.home) {
          this.home.hidden = false;
          this.home.disabled = false;
        }
      }
    }
    return result;
  }

  destroy() {
    this.show(null);
    this.retry.onclick = this.decline.onclick = null;
    if (this.home) this.home.onclick = null;
  }
}
