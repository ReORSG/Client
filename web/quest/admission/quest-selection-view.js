import {boundary, fail} from "../../shared/io.js";

function repairOperation({kind}) {
  if (kind === "invalid_published_data") return "revision";
  if (["missing", "unavailable", "corrupt"].includes(kind)) return "download";
  return null;
}

export class QuestSelectionView {
  #visit = null;

  constructor(panel, start, checkRevision, retryDownload) {
    this.panel = panel;
    this.list = panel.querySelector("select");
    this.status = panel.querySelector("[role=status]");
    this.start = panel.querySelector("#offline-quest-start");
    this.revision = panel.querySelector("#offline-quest-check-revision");
    this.alternative = panel.querySelector("#offline-quest-repair-alternative");
    this.list.onchange = () => this.#renderSelection();
    this.start.onclick = () => this.startSelected(start);
    const repair = button => {
      if (button.hidden) return;
      return button.dataset.operation === "revision"
        ? this.#run(checkRevision, "修正版を確認できませんでした。", false)
        : this.#run(retryDownload, "クエストデータを再ダウンロードできませんでした。", false);
    };
    this.revision.onclick = () => repair(this.revision);
    this.alternative.onclick = () => repair(this.alternative);
  }

  show(entries, canStart, revision) {
    this.#visit ??= {entries:[], canStart:false, busy:false};
    this.refresh(entries, canStart, revision);
    this.panel.hidden = false;
  }

  refresh(entries, canStart, revision) {
    const visit = this.#visit;
    if (!visit) return;
    const selectedId = visit.revision === revision ? this.#selected()?.quest_id : undefined;
    visit.revision = revision;
    visit.entries = entries;
    visit.canStart = canStart;
    const placeholder = this.list.ownerDocument.createElement("option");
    placeholder.textContent = "クエストを選択";
    placeholder.disabled = true;
    const options = entries.map((entry, index) => {
      const option = this.list.ownerDocument.createElement("option");
      option.value = String(index);
      const waves = entry.wave_count == null ? "Wave数未取得" : `${entry.wave_count} Wave`;
      const availability = entry.readiness.ok ? "選択可能"
        : entry.readiness.diagnostic ?? entry.readiness.error ?? "利用不可";
      option.textContent = `Quest ${entry.quest_id} | ${waves} | ${availability}`;
      option.disabled = !entry.readiness.ok;
      return option;
    });
    this.list.replaceChildren(placeholder, ...options);
    const index = entries.findIndex(entry => entry.quest_id === selectedId && entry.readiness.ok);
    this.list.selectedIndex = index + 1;
    this.#renderSelection();
  }

  #selected() { return this.#visit?.entries[this.list.selectedIndex - 1]; }

  #repairIssue(excluded = null) {
    return this.#visit?.entries.find(({readiness}) => {
      const action = repairOperation(readiness);
      return action && action !== excluded;
    })?.readiness;
  }

  #renderRepairs(visit, issue) {
    const primary = issue && repairOperation(issue);
    const alternate = primary && this.#repairIssue(primary);
    for (const [button, action] of [[this.revision, primary], [this.alternative, alternate && repairOperation(alternate)]]) {
      button.hidden = !action;
      button.disabled = visit.busy;
      button.dataset.operation = action ?? "";
      button.textContent = action === "revision" ? "修正版を確認" : "再ダウンロード";
    }
  }

  startSelected(start) {
    const entry = this.#selected();
    if (!this.#visit?.canStart || !entry?.readiness.ok) return fail("開始できるクエストを選んでください。");
    const revision = this.#visit.revision;
    return this.#run(() => start(entry.quest_id, revision), undefined, true, entry.quest_id);
  }

  #renderSelection() {
    const visit = this.#visit;
    if (!visit) return;
    const entry = this.#selected();
    const available = visit.entries.some(candidate => candidate.readiness.ok);
    this.list.disabled = visit.busy || !visit.entries.length;
    this.start.disabled = visit.busy || !visit.canStart || !entry?.readiness.ok;
    const issue = this.#repairIssue();
    this.#renderRepairs(visit, issue);
    const unavailable = issue ?? visit.entries.find(candidate => !candidate.readiness.ok)?.readiness;
    this.status.textContent = !available
      ? ["利用できるクエストデータがありません。", unavailable?.error ?? unavailable?.diagnostic, unavailable?.path]
        .filter(Boolean).join("\n")
      : !entry ? issue?.error ?? "クエストを選択してください。"
      : !entry.readiness.ok ? [entry.readiness.error, entry.readiness.diagnostic].filter(Boolean).join("\n")
        : !visit.canStart ? "この配布にはクエスト戦闘画面の設定がありません。" : "";
  }

  async #run(action, error = "クエストを開始できませんでした。", closeOnSuccess = true, questId = null) {
    const visit = this.#visit;
    if (!visit || visit.busy) return fail("クエスト選択を操作できません。");
    const revision = visit.revision;
    visit.busy = true;
    this.#renderSelection();
    const outcome = await boundary(action);
    const result = outcome.ok ? outcome.value : outcome;
    if (this.#visit !== visit) return result;
    if (questId !== null && visit.revision !== revision) {
      visit.busy = false;
      this.#renderSelection();
      return result;
    }
    if (result.ok && closeOnSuccess && (questId === null || result.value !== null)) this.close();
    else {
      visit.busy = false;
      const failure = outcome.ok && outcome.value;
      if (questId !== null && failure?.dataType === "game_assets" && !failure.ok) {
        const entries = visit.entries.map(entry => {
          if (entry.quest_id !== questId) return entry;
          const waveCount = failure.path === `./assets/quest/${questId}.json` ? null : entry.wave_count;
          return {...entry, wave_count:waveCount, readiness:failure};
        });
        this.refresh(entries, visit.canStart, visit.revision);
      }
      this.#renderSelection();
      const message = outcome.ok ? outcome.value.userMessage ?? (outcome.value.ok ? null :
        failure?.dataType === "game_assets" ? failure.error : error) : error;
      if (message) {
        this.status.textContent = closeOnSuccess ? message : [this.status.textContent, message].filter(Boolean).join("\n");
      }
    }
    return result;
  }

  close() {
    this.#visit = null;
    this.panel.hidden = true;
    this.list.replaceChildren();
  }
}
