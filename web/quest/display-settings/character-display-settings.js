import {readSettingText} from "../../data/storage/settings-file.js";
import {updateDisplaySelection} from "./display-selection-file.js";
import {rustCore} from "../../shared/rust-core.js";

const FILE = "character_display_selections.json";
const TEMPORARY = "character_display_selections.pending.json";
const EMPTY = '{"schema_version":2,"selections":[]}';
export {EMPTY as EMPTY_CHARACTER_DISPLAY_SELECTIONS};

const selectionsFile = {file:FILE, temporary:TEMPORARY, empty:EMPTY, validate:checked};

function checked(text) {
  const result = JSON.parse(rustCore().character_display_selections(text));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readCharacterDisplaySettings() {
  return checked(await readSettingText(FILE) ?? EMPTY);
}

export async function resolveCharacterDisplay(gameAssets, id, orientation) {
  const saved = await readSettingText(FILE) ?? EMPTY;
  return gameAssets.resolveCharacterDisplay(saved, id, orientation);
}

export async function readCharacterMovementModel(gameAssets, id, orientation) {
  return gameAssets.characterMovementModel(await readSettingText(FILE) ?? EMPTY, id, orientation);
}

export function saveCharacterDisplaySelection(gameAssets, selection, generation, current) {
  return update(gameAssets, selection, generation, false, current);
}

export function removeCharacterDisplaySelection(gameAssets, id, orientation, generation, current, selected) {
  return update(gameAssets, selected ?? [id, orientation], generation, true, current);
}

function update(gameAssets, selection, generation, remove, current) {
  return updateDisplaySelection(selectionsFile, generation,
    saved => gameAssets.updateCharacterDisplay(saved, selection, remove), current);
}
