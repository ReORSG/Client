use crate::assets::game_assets::Sources;
use crate::quest::party::{MAX_REVISION, Snapshot};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
struct SavedParty {
    quest_id: u32,
    party_snapshot: Snapshot,
    party_revision: u64,
    #[serde(default, deserialize_with = "super::present_helper")]
    quest_helper: Option<super::QuestHelper>,
    ally_states: Vec<Ally>,
}

#[derive(Deserialize)]
struct Ally {
    character_id: u32,
    formation_slot_id: u8,
    state: AllyState,
}

#[derive(Deserialize)]
struct AllyState {
    ability_states: [AbilityUsage; 2],
}

#[derive(Deserialize)]
struct AbilityUsage {
    ability_id: u32,
    #[serde(rename = "activation_count")]
    _activation_count: u32,
    #[serde(rename = "activated_this_turn")]
    _activated_this_turn: bool,
    #[serde(rename = "ally_ko_stack_count")]
    _ally_ko_stack_count: u32,
}

pub fn validate_saved_party(snapshot: &Value, sources: &Sources) -> Result<(), String> {
    let saved = SavedParty::deserialize(snapshot).map_err(|error| error.to_string())?;
    if !(1..=MAX_REVISION).contains(&saved.party_revision) {
        return Err("Invalid saved Quest party revision".into());
    }
    if let Some(helper) = &saved.quest_helper {
        helper.validate_members(&saved.party_snapshot)?;
    }
    saved.party_snapshot.validate_with_helper(
        sources,
        saved.quest_helper.as_ref().map(|helper| helper.position_no),
    )?;
    saved
        .party_snapshot
        .validate_quest_attribute(saved.quest_id, sources)?;
    let allies: BTreeMap<_, _> = saved
        .ally_states
        .iter()
        .map(|ally| ((ally.character_id, ally.formation_slot_id), ally))
        .collect();
    if allies.len() != saved.ally_states.len() || allies.len() != saved.party_snapshot.members.len()
    {
        return Err("Saved Quest party does not match ally states".into());
    }
    for member in &saved.party_snapshot.members {
        let ally = allies
            .get(&(member.character_id, member.position_no))
            .ok_or("Saved Quest party position does not match ally state")?;
        let expected = member.ability_ids.into_iter();
        let actual = ally
            .state
            .ability_states
            .iter()
            .map(|ability| ability.ability_id);
        if !actual.eq(expected) {
            return Err("Saved Quest Ability state does not match equipment slot order".into());
        }
    }
    Ok(())
}
