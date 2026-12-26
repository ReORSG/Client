import {fail, ok} from "../../shared/io.js";
import {QuestPartyView} from "./quest-party-view.js";
import {rasterizeSceneLabel} from "../../scene/rendering/scene-text.js";

const FORMATION_SCENE = "user/unit/formation/quest";
const PARTY_SWITCH = new Map([["ui.button.party_switch_left", -1], ["ui.button.party_switch_right", 1]]);

export function installQuestPartySceneView(runtime, view, canLeaveEconomy) {
  const partyView = new QuestPartyView(document.querySelector("#offline-quest-party"),
    runtime.questParty, () => runtime.gameAssets.questPartyCharacterAbilities(),
    saved => { runtime.questPartyState = saved; }, () => runtime.gameAssets.questCatalogRevision,
    () => runtime.questRecoveryReadOnly?.(), members => runtime.gameAssets.questPartySummary(members),
    (id, awakenings) => runtime.gameAssets.readCharacterListIcon(id, awakenings, view.assets),
    () => { if (view.current?.scene.scene === FORMATION_SCENE) view.refresh(); });
  const labels = new Map();
  const releaseLabel = ref => {
    const nameLabel = labels.get(ref);
    if (!nameLabel) return;
    view.renderer.release(nameLabel.image);
    nameLabel.image.width = nameLabel.image.height = 0;
    labels.delete(ref);
  };
  const releaseLabels = () => { for (const ref of labels.keys()) releaseLabel(ref); };
  function drawName(nodes, ref, text, align) {
    const index = nodes.findIndex(node => node.ref === ref);
    if (index < 0 || !text) { releaseLabel(ref); return; }
    const frame = nodes[index];
    const fontSize = frame.geometry.height;
    let label = labels.get(ref);
    if (label?.text !== text || label.fontSize !== fontSize) {
      releaseLabel(ref);
      label = {...rasterizeSceneLabel({text, font_size:fontSize, color:"#ffffff", align}, 0), text, fontSize};
      labels.set(ref, label);
    }
    // Fit the raster inside the window with the smaller width/height ratio, preserving its aspect ratio.
    const scale = Math.min(1, frame.geometry.width / label.geometry.width, frame.geometry.height / label.geometry.height);
    // Move the raster center by half the remaining width to align its right edge with the frame.
    const offset = align === "right" ? (frame.geometry.width - label.geometry.width * scale) / 2 : 0;
    const [a, b, c, d, x, y] = frame.matrix;
    nodes.splice(index + 1, 0, {...label, ref:`${ref}:name`, sceneText:true, clip:frame.clip,
      matrix:[a * scale, b * scale, c * scale, d * scale, x + a * offset, y + b * offset], interactive:false});
  }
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
      releaseLabels();
      view.renderer.canvas.removeEventListener("click", dismissAlert);
      partyView.panel.removeEventListener("click", dismissAlert);
    },
    frame(state, nodes) {
      if (state.scene.scene !== FORMATION_SCENE) { releaseLabels(); return; }
      for (const node of nodes) {
        if (node.ref === "ui.image.touch_alert" && dismissed.has(state)) node.visible = false;
        if (PARTY_SWITCH.has(node.ref) || node.ref === "ui.button.select_remove_unit_single") node.interactive = true;
      }
      drawName(nodes, "ui.window.party_name", partyView.displayedPartyName);
      const formationName = partyView.displayedFormationName?.replace(/(★1[0-9]+)$/u, "\n$1");
      drawName(nodes, "ui.button.formation_name", formationName, "right");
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
