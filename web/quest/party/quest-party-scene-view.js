import {fail, ok} from "../../shared/io.js";
import {QuestPartyView} from "./quest-party-view.js";

const FORMATION_SCENE = "user/unit/formation/quest";
const PARTY_SWITCH = new Map([["ui.button.party_switch_left", -1], ["ui.button.party_switch_right", 1]]);

export function installQuestPartySceneView(runtime, view, canLeaveEconomy) {
  const partyView = new QuestPartyView(document.querySelector("#offline-quest-party"),
    runtime.questParty, () => runtime.gameAssets.questPartyCharacterAbilities(),
    saved => { runtime.questPartyState = saved; }, () => runtime.gameAssets.questCatalogRevision,
    () => runtime.questRecoveryReadOnly?.(), members => runtime.gameAssets.questPartySummary(members),
    (id, awakenings) => runtime.gameAssets.readCharacterListIcon(id, awakenings, view.assets));
  const dismissed = new WeakSet();
  const dismissAlert = () => {
    const state = view.current;
    if (state?.scene.scene !== FORMATION_SCENE || dismissed.has(state) || view.loading) return;
    dismissed.add(state);
    view.refresh();
  };
  view.renderer.canvas.addEventListener("click", dismissAlert);
  partyView.panel.addEventListener("click", dismissAlert);
  view.questPartyScene = {
    dispose() {
      view.renderer.canvas.removeEventListener("click", dismissAlert);
      partyView.panel.removeEventListener("click", dismissAlert);
    },
    frame(state, nodes) {
      if (state.scene.scene !== FORMATION_SCENE) return;
      for (const node of nodes) {
        if (node.ref === "ui.image.touch_alert" && dismissed.has(state)) node.visible = false;
        if (PARTY_SWITCH.has(node.ref) || node.ref === "ui.button.select_remove_unit_single") node.interactive = true;
      }
    },
    activate(reference) {
      if (view.current?.scene.scene !== FORMATION_SCENE) return false;
      if (PARTY_SWITCH.has(reference)) partyView.switchParty(PARTY_SWITCH.get(reference));
      else if (reference === "ui.button.select_remove_unit_single") partyView.removeSelectedMember();
      else return false;
      dismissAlert();
      return true;
    },
  };
  const setSceneLoading = view.setLoading.bind(view);
  view.setLoading = (loading, overlay) => {
    partyView.panel.inert = loading;
    setSceneLoading(loading, overlay);
  };
  const canLeaveScene = view.canTransition;
  view.canTransition = (name, authorization) => {
    if (runtime.questRecoveryReadOnly?.())
      return fail("クエストの安全な停止を確認できないため、画面を切り替えられません。");
    const permitted = canLeaveScene(name, authorization);
    if (!permitted.ok) return permitted;
    const economy = canLeaveEconomy();
    if (!economy.ok) return economy;
    return partyView.editing ? partyView.requestClose() : ok(null);
  };
  return partyView;
}
