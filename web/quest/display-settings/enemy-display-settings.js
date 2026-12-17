import {readSettingText} from "../../data/storage/settings-file.js";
import {updateDisplaySelection} from "./display-selection-file.js";
import {rustCore} from "../../shared/rust-core.js";

const FILE = "enemy_display_selections.json";
const TEMPORARY = "enemy_display_selections.pending.json";
const EMPTY = '{"schema_version":1,"selections":[]}';
export {EMPTY as EMPTY_ENEMY_DISPLAY_SELECTIONS};

const selectionsFile = {file:FILE, temporary:TEMPORARY, empty:EMPTY, validate:checked};

function checked(text) {
  const result = JSON.parse(rustCore().enemy_display_selections(text));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readEnemyDisplaySettings() {
  return checked(await readSettingText(FILE) ?? EMPTY);
}

export async function readEnemyMovementModel(gameAssets, questId, enemyId, orientation) {
  return gameAssets.enemyMovementModel(await readSettingText(FILE) ?? EMPTY, questId, enemyId, orientation);
}

export function saveEnemyDisplaySelection(gameAssets, selection, generation, current) {
  return update(gameAssets, selection, generation, false, current);
}

export function removeEnemyDisplaySelection(gameAssets, key, generation, current, selected) {
  return update(gameAssets, selected ?? key, generation, true, current);
}

function update(gameAssets, selection, generation, remove, current) {
  return updateDisplaySelection(selectionsFile, generation, saved => remove
    ? gameAssets.removeEnemyDisplay(saved, selection) : gameAssets.updateEnemyDisplay(saved, selection), current);
}
