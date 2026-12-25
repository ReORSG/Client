use super::party::{SLOT_COUNT, validate_abilities};
use super::party_storage::{
    PlacementRevisions, SavedPlacementCollection, UNIT_SETTINGS_REVISION, owned_unit_settings,
    owned_unit_settings_revision,
};
use crate::assets::game_assets::Sources;
use crate::serialization::value::{incrementable_safe_u64, positive_safe_u64};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PartyEditJournal {
    generation: u64,
    previous_revision: u64,
    owned_unit_settings_revision: u64,
    previous_sha256: String,
    party_sha256: String,
    party_payload: Value,
}

const EDIT_PENDING: &str = "quest_party_edit_pending";

pub(crate) fn require_settled_edit(economy: &Value) -> Result<(), &'static str> {
    if !economy[EDIT_PENDING].is_null() {
        return Err("未完了のクエスト編成保存を復旧してください。");
    }
    Ok(())
}

pub fn edit_journal(mut economy: Value, operation: &str, args: &Value) -> Result<Value, String> {
    let pending = !economy[EDIT_PENDING].is_null();
    match operation {
        "pending" => Ok(json!(pending)),
        "guard" => require_settled_edit(&economy)
            .map(|()| Value::Null)
            .map_err(str::to_owned),
        "read" if !pending => Ok(Value::Null),
        "read" | "finish" => {
            let generation = args[0].as_u64().ok_or("Invalid deletion generation")?;
            let journal = if pending {
                validate_party_edit_journal(&economy, generation)?
            } else {
                Value::Null
            };
            if operation == "read" {
                return Ok(journal);
            }
            if !pending || journal != args[1] {
                return Err("編成の復旧記録が変更されました。".into());
            }
            if let Some(state) = economy.as_object_mut() {
                state.remove(EDIT_PENDING);
            }
            Ok(economy)
        }
        _ => Err("Unknown Quest party edit journal operation".into()),
    }
}

fn validate_party_edit_journal(economy: &Value, generation: u64) -> Result<Value, String> {
    const INVALID: &str = "クエスト編成の復旧記録が不正です。";
    let journal = &economy[EDIT_PENDING];
    let record = PartyEditJournal::deserialize(journal).map_err(|_| INVALID)?;
    let party = SavedPlacementCollection::parse(&record.party_payload.to_string())?;
    if record.generation != generation
        || owned_unit_settings_revision(economy)? != record.owned_unit_settings_revision
        || record.previous_revision == 0
        || record.previous_revision.checked_add(1) != Some(party.revision)
        || !crate::assets::browser_policy::hash(&json!(record.previous_sha256))
        || !crate::assets::browser_policy::hash(&json!(record.party_sha256))
    {
        return Err(INVALID.into());
    }
    owned_unit_settings(economy)?;
    Ok(journal.clone())
}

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
