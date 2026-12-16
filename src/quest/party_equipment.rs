use super::party::{SLOT_COUNT, validate_abilities};
use super::party_storage::{
    PlacementRevisions, SavedPlacementCollection, UNIT_SETTINGS_REVISION, owned_unit_settings,
};
use crate::assets::game_assets::Sources;
use crate::serialization::value::{incrementable_safe_u64, positive_safe_u64};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EquipmentEdit {
    pub owned_instance_id: u64,
    pub quest_arena_ability_ids: [u32; SLOT_COUNT],
}

/// Prepare the economy and placement together for the caller's durable save.
pub fn prepare_placement_and_equipment(
    current: &SavedPlacementCollection,
    proposed: &SavedPlacementCollection,
    economy: &Value,
    sources: &Sources,
    expected: &PlacementRevisions,
    edits: &[EquipmentEdit],
) -> Result<Value, String> {
    proposed.validate_changes(current, economy, sources, expected)?;
    let mut next = economy.clone();
    if !edits.is_empty() {
        apply_equipment_edits(&mut next, sources, edits)?;
    }
    Ok(json!({"economy":next,"party_payload":proposed}))
}

fn apply_equipment_edits(
    economy: &mut Value,
    sources: &Sources,
    edits: &[EquipmentEdit],
) -> Result<(), String> {
    let mut settings = owned_unit_settings(economy)?;
    let inventory = super::storage::owned_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    let owned: BTreeMap<_, _> = inventory
        .iter()
        .filter_map(|slot| {
            Some((
                positive_safe_u64(&slot["owned_instance_id"])?,
                slot["character_id"].as_u64()?,
            ))
        })
        .collect();
    let mut seen = BTreeSet::new();
    let mut changed = false;
    for edit in edits {
        if !seen.insert(edit.owned_instance_id) {
            return Err("Duplicate Quest equipment edit for the same owned instance".into());
        }
        let character_id = owned
            .get(&edit.owned_instance_id)
            .and_then(|&id| u32::try_from(id).ok())
            .ok_or("Quest equipment target is no longer owned")?;
        let character = sources
            .characters
            .get(&character_id)
            .ok_or("unknown Quest Character")?;
        validate_abilities(character.attribute, &edit.quest_arena_ability_ids, sources)?;
        let unit = settings
            .get_mut(&edit.owned_instance_id)
            .ok_or("Missing owned unit settings")?;
        changed |= unit.quest_arena_ability_ids != edit.quest_arena_ability_ids;
        unit.quest_arena_ability_ids = edit.quest_arena_ability_ids;
    }
    if changed {
        let revision = incrementable_safe_u64(&economy[UNIT_SETTINGS_REVISION])
            .ok_or("Owned unit settings revision exhausted")?;
        economy["owned_unit_settings"] = json!(settings);
        economy[UNIT_SETTINGS_REVISION] = json!(revision + 1);
    }
    Ok(())
}
