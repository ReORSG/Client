use crate::platform::response;
use serde_json::json;
use std::collections::BTreeSet;
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn validate_quest(text: &str, item_ids: &str) -> String {
    response((|| {
        let items: BTreeSet<u32> = crate::serialization::json::parse(item_ids)?;
        let definition = crate::quest::definition(text, &items)?;
        Ok(json!({"wave_count": definition.waves.len()}))
    })())
}

#[wasm_bindgen]
pub fn validate_quest_party(
    text: &str,
    characters: &str,
    abilities: &str,
    formations: &str,
) -> String {
    response((|| {
        let sources = crate::assets::game_assets::Sources {
            characters: crate::assets::character_source::parse(characters)?,
            abilities: crate::assets::ability_source::parse(abilities)?,
            formations: crate::assets::formation_source::parse(formations)?,
            ..Default::default()
        };
        let party = crate::quest::party::QuestPartyData::parse_saved(text)?;
        party.validate(&sources)?;
        serde_json::to_value(party).map_err(|e| e.to_string())
    })())
}

#[wasm_bindgen]
pub fn quest_party_collection_schema_version() -> u32 {
    crate::quest::party_storage::PLACEMENT_SCHEMA_VERSION
}

#[wasm_bindgen]
pub fn cycle_quest_party(ids: &str, current: u32, direction: i32) -> String {
    let result = crate::serialization::json::parse::<Vec<u32>>(ids).map(|ids| {
        json!(crate::quest::party_storage::cycle_party(
            &ids, current, direction
        ))
    });
    response(result)
}

#[wasm_bindgen]
pub fn validate_saved_quest_placement(text: &str) -> String {
    response(
        crate::quest::party_storage::SavedPlacementCollection::parse(text).map(|_| json!(null)),
    )
}

#[wasm_bindgen]
pub fn check_story_recovery_party_inputs(text: &str, party_id: u32, state: &str) -> String {
    response((|| {
        let economy = crate::serialization::json::parse_value(state)?;
        let collection = crate::quest::party_storage::SavedPlacementCollection::parse(text)?;
        Ok(json!(
            collection.has_valid_local_party_inputs(party_id, &economy)?
        ))
    })())
}
