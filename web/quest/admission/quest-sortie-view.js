import {boundary, fail, ok} from "../../shared/io.js";
import {verifyLocalOperationSession} from "../../storage/offline-store.js";
import {renderSortieMembers} from "../party/quest-party-view.js";

export function installQuestSortieView(runtime, view, {gameAssets, sceneAssets, sceneVersion, signal, isCurrentRuntime, showError}) {
  let assistSelection = null;
  const assistPanel = document.querySelector("#offline-quest-assist");
  const assistCandidates = assistPanel.querySelector("[data-assist-candidates]");
  const assistStatus = assistPanel.querySelector("[role=status]");
  const sortiePanel = document.querySelector("#offline-sortie-party");
  const sortieChoices = sortiePanel.querySelector("[data-sortie-parties]");
  const sortieStatus = sortiePanel.querySelector("[role=status]");
  const sortieStart = sortiePanel.querySelector("[data-sortie-start]");
  const sortieCancel = sortiePanel.querySelector("[data-sortie-cancel]");
  const sortieHome = sortiePanel.querySelector("[data-sortie-home]");
  const assistHome = assistPanel.querySelector("[data-assist-home]");
  const isAssistCurrent = selection => isCurrentRuntime() && assistSelection === selection &&
    gameAssets.questCatalogRevision === selection.revision && sceneAssets.dictionaryGenerationId === selection.generation;
  const admitSortieInput = async selection => {
    const admitted = await boundary(() => verifyLocalOperationSession(true));
    return admitted.ok && isAssistCurrent(selection) ? ok(null)
      : admitted.ok ? fail("出撃を選び直してください。") : admitted;
  };
  runtime.captureQuestSelection = route => ({
    route, catalog_revision:gameAssets.questCatalogRevision,
    dictionary_generation:sceneAssets.dictionaryGenerationId,
    scroll:Array.from(view.current?.groups ?? [], ([name, group]) => ({name, x:group.x, y:group.y})),
  });
  runtime.restoreQuestSelection = result => {
    const context = result?.return_context;
    const selection = context?.selection;
    if (runtime.active?.scene !== "quest/quest_select" || !selection || context.run_id !== result.quest_run_id ||
        context.quest_id !== result.quest_id || selection.catalog_revision !== gameAssets.questCatalogRevision ||
        selection.dictionary_generation !== sceneAssets.dictionaryGenerationId ||
        typeof selection.route !== "string" || !Array.isArray(selection.scroll)) return;
    const routes = gameAssets.questRoutes();
    if (!routes.ok || routes.value[selection.route] !== result.quest_id) return;
    for (const position of selection.scroll) {
      if (!view.current?.groups.has(position?.name) || !Number.isFinite(position.x) || !Number.isFinite(position.y)) continue;
      view.scroll(position.name, position.x, position.y);
    }
  };
  runtime.openOfflineAssistSelection = async (route, questId, continueTransition, questName) => {
    const origin = runtime.active;
    if (origin?.scene !== "quest/quest_select" || assistSelection) return fail("クエストを選び直してください。");
    const ready = gameAssets.questReady(questId);
    if (!ready.ok) return ready;
    const selection = {route, questId, revision:gameAssets.questCatalogRevision,
      generation:sceneAssets.dictionaryGenerationId, candidates:[]};
    assistSelection = selection;
    const prepared = await runtime.prepareOfflineAssistSortie(route, async () => {
      const opened = await (continueTransition ? continueTransition("quest/assist_select")
        : runtime.transition("quest/assist_select", sceneVersion, selection.generation));
      if (!opened.ok) return opened;
      if (!isAssistCurrent(selection) || runtime.active?.scene !== "quest/assist_select")
        return fail("助っ人選択画面が変更されました。");
      const candidates = await gameAssets.randomQuestHelpers(signal, questId);
      if (!isAssistCurrent(selection) || runtime.active?.scene !== "quest/assist_select")
        return fail("助っ人候補の準備中にゲームデータが変更されました。");
      if (!candidates.ok) return candidates;
      selection.candidates = candidates.value;
      return ok({candidates:selection.candidates});
    }, questName);
    if (!prepared.ok) {
      if (assistSelection === selection) {
        assistSelection = null;
        if (runtime.active?.scene === "quest/assist_select") assistStatus.textContent = prepared.error;
      }
      return prepared;
    }
    selection.session = prepared.value;
    if (isAssistCurrent(selection)) renderAssistCandidates(selection);
    return ok(null);
  };
  const cancelSortie = async () => {
    const selection = assistSelection;
    if (!selection) {
      if (runtime.active?.scene === "quest/assist_select") {
        const returned = await runtime.returnToScene("quest/quest_select", sceneVersion, sceneAssets.dictionaryGenerationId);
        if (!returned.ok) showError(returned.error, "クエスト選択へ戻れませんでした。");
      }
      return;
    }
    if (!selection.session || selection.busy) return;
    selection.busy = true;
    try {
      const returned = await selection.session.cancel(() => runtime.returnToScene("quest/quest_select", sceneVersion, selection.generation));
      if (!returned.ok) {
        if (returned.canReturnHome) {
          selection.homeOffered = true;
          sortieHome.hidden = false;
          assistHome.hidden = false;
        }
        showError(returned.error, "クエスト選択へ戻れませんでした。");
      } else if (runtime.active?.scene === "quest/quest_select" && assistSelection === selection) assistSelection = null;
    } finally { selection.busy = false; }
  };
  assistPanel.querySelector("[data-assist-back]").onclick = cancelSortie;
  sortieCancel.onclick = cancelSortie;
  const returnSortieHome = async () => {
    const selection = assistSelection;
    if (!selection?.homeOffered || selection.busy) return;
    selection.busy = true;
    try {
      const returned = await selection.session.returnHome();
      if (returned.ok) assistSelection = null;
      else showError(returned.error, "ホームへ戻れませんでした。");
    } finally { selection.busy = false; }
  };
  sortieHome.onclick = returnSortieHome;
  assistHome.onclick = returnSortieHome;
  runtime.startSelectedOfflineSortie = async continueTransition => {
    const selection = assistSelection;
    if (!selection?.session || selection.busy || runtime.active?.scene !== "select_party") return fail("出撃を選び直してください。");
    selection.busy = true;
    try {
      const admitted = await admitSortieInput(selection);
      if (!admitted.ok) return admitted;
      const result = await selection.session.startSelected(continueTransition);
      if (!result.ok && isAssistCurrent(selection)) sortieStatus.textContent = result.error;
      return result;
    } finally { selection.busy = false; }
  };
  sortieStart.onclick = () => runtime.startSelectedOfflineSortie();
  function renderSortieParties(selection) {
    sortieChoices.replaceChildren();
    sortieHome.hidden = !selection.homeOffered;
    const session = selection.session;
    sortieStatus.textContent = `助っ人 ${session.helper.player_name}`;
    const cards = new Map();
    for (const party of session.parties) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = party.party_name || `パーティ${party.party_id}`;
      renderSortieMembers(button, party, id => sceneAssets.ownedCharacterCard(id), cards,
        () => isAssistCurrent(selection) && runtime.active?.scene === "select_party",
        error => { sortieStatus.textContent = error; });
      button.disabled = !party.eligible;
      button.setAttribute("aria-pressed", String(session.selectedPartyId === party.party_id));
      button.onclick = async () => {
        if (selection.busy || !isAssistCurrent(selection)) return;
        selection.busy = true;
        try {
          const admitted = await admitSortieInput(selection);
          if (!admitted.ok) { sortieStatus.textContent = admitted.error; return; }
          const result = session.selectParty(party.party_id);
          if (result.ok) {
            for (const choice of sortieChoices.children)
              choice.setAttribute("aria-pressed", String(choice === button));
            sortieStart.disabled = !session.selectedPartyId;
          }
          else sortieStatus.textContent = result.error;
        } finally { selection.busy = false; }
      };
      sortieChoices.append(button);
    }
    sortieStart.disabled = !session.selectedPartyId;
  }
  function renderAssistCandidates(selection) {
    assistCandidates.replaceChildren();
    assistHome.hidden = !selection.homeOffered;
    assistStatus.textContent = selection.candidates.length ? "" : "助っ人候補を確認しています。";
    for (const [index, candidate] of selection.candidates.entries()) {
      const button = assistPanel.ownerDocument.createElement("button");
      button.type = "button";
      button.textContent = `${candidate.player_name}・Character ID ${candidate.character_id}・Lv ${candidate.level}・覚醒 ${candidate.awakening_count}${candidate.skill_allowed ? "" : "・Skill使用不可"}`;
      button.setAttribute("aria-pressed", "false");
      button.disabled = !selection.session || selection.homeOffered === true;
      button.onclick = async () => {
        if (!selection.session || selection.busy || !isAssistCurrent(selection) || runtime.active?.scene !== "quest/assist_select") return;
        selection.busy = true;
        try {
          const admitted = await admitSortieInput(selection);
          if (!admitted.ok) { assistStatus.textContent = admitted.error; return; }
          const opened = await selection.session.chooseHelper(index, () =>
            runtime.transition("select_party", sceneVersion, selection.generation));
          if (!opened.ok) {
            if (runtime.active?.scene === "select_party") {
              sortiePanel.hidden = false;
              sortieChoices.replaceChildren();
              sortieStart.disabled = true;
              sortieHome.hidden = true;
              sortieStatus.textContent = opened.error;
            } else assistStatus.textContent = opened.error;
            return;
          }
          if (isAssistCurrent(selection)) {
            sortiePanel.hidden = false;
            renderSortieParties(selection);
          }
        } finally { selection.busy = false; }
      };
      assistCandidates.append(button);
    }
  }
  return {
    checkEntry(ready) {
      const selection = assistSelection;
      if (!selection || !isAssistCurrent(selection) || runtime.active?.scene !== "quest/quest_select")
        return fail("助っ人選択に対応するクエストを確認できません。");
      const routes = gameAssets.questRoutes();
      if (!routes.ok) return routes;
      if (routes.value[selection.route] !== selection.questId) return fail("クエストを選び直してください。");
      return ready;
    },
    blocksTransition() {
      return ["quest/assist_select", "select_party"].includes(runtime.active?.scene) &&
        assistSelection !== null && !assistSelection.busy;
    },
    commit(name) {
      assistPanel.hidden = name !== "quest/assist_select" || assistSelection === null;
      if (!assistPanel.hidden) renderAssistCandidates(assistSelection);
      else { assistCandidates.replaceChildren(); }
      sortiePanel.hidden = name !== "select_party" || !assistSelection?.session?.helper;
      if (!sortiePanel.hidden) renderSortieParties(assistSelection);
      if (assistSelection && !["quest/assist_select", "select_party"].includes(name) && !assistSelection.busy) {
        const abandoned = assistSelection;
        assistSelection = null;
        if (abandoned.session) void boundary(() => abandoned.session.release(true));
      }
    },
    refresh() {
      if (assistSelection && runtime.active?.scene === "quest/assist_select") {
        renderAssistCandidates(assistSelection);
      }
    },
  };
}
