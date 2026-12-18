use crate::quest::{
    checkpoint::DropHistory, metadata::Metadata, placement::OccupiedSlots,
    runtime::placement::BOARD_SIZE,
};
use crate::serialization::json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod drops;
pub use crate::quest::placement::Drop;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WavePlan {
    pub wave_index: u32,
    pub enemies: Vec<PlannedEnemy>,
}

#[derive(Deserialize, PartialEq, Serialize)]
pub struct EnemyIdentity {
    pub character_instance_id: u32,
    pub enemy_id: u32,
    pub formation_slot_id: u8,
    pub occupied_slots: Vec<u8>,
}

#[derive(Deserialize, Serialize)]
pub struct PlannedEnemy {
    #[serde(flatten)]
    pub identity: EnemyIdentity,
    pub drop: BTreeMap<String, Drop>,
    pub bosstype: u8,
    pub source_candidate_index: usize,
}

pub fn validate_wave_plans(snapshot: &str, quest: &str) -> Result<(), String> {
    let snapshot: Value = json::parse(snapshot)?;
    restore_wave_inputs(&snapshot, quest).map(|_| ())
}

pub(super) fn restore_wave_inputs(
    snapshot: &Value,
    quest: &str,
) -> Result<(Vec<WavePlan>, Metadata, DropHistory), String> {
    let quest: Value = json::parse(quest)?;
    let metadata = Metadata::from_quest(&quest)?;
    let plans =
        Vec::<WavePlan>::deserialize(&snapshot["wave_plans"]).map_err(|error| error.to_string())?;
    let resume =
        u32::deserialize(&snapshot["resume_wave_index"]).map_err(|_| "Invalid resume Wave")?;
    if resume == 0
        || resume as usize > plans.len()
        || plans.len()
            != quest
                .as_object()
                .ok_or("Invalid Quest definition")?
                .keys()
                .filter(|key| key.starts_with("wave"))
                .count()
    {
        return Err("Quest checkpoint Wave count mismatch".into());
    }
    let mut instances = BTreeSet::new();
    for ally in snapshot["ally_states"]
        .as_array()
        .ok_or("Missing ally states")?
    {
        let id =
            u32::deserialize(&ally["character_instance_id"]).map_err(|error| error.to_string())?;
        if id == 0 || !instances.insert(id) {
            return Err("Invalid or duplicate Quest ally instance".into());
        }
    }
    for (index, plan) in plans.iter().enumerate() {
        if u64::from(plan.wave_index) != index as u64 + 1 {
            return Err("Quest checkpoint Wave order mismatch".into());
        }
        let key = format!("wave{}", plan.wave_index);
        validate_wave(plan, &quest[&key]["placement"], &mut instances)?;
        if plan.wave_index == resume {
            validate_enemy_states(&snapshot["enemy_states"], plan)?;
        }
    }
    let drops = drops::validate(snapshot, &plans, resume)?;
    Ok((plans, metadata, drops))
}

pub(super) fn read_bosstype(source: &Value) -> Result<u8, String> {
    u8::deserialize(source.get("bosstype").ok_or("Missing Quest bosstype")?)
        .ok()
        .filter(|&boss| boss <= 3)
        .ok_or_else(|| "Invalid Quest bosstype".into())
}

pub(super) fn validate_wave(
    plan: &WavePlan,
    placement: &Value,
    instances: &mut BTreeSet<u32>,
) -> Result<(), String> {
    let bad = || {
        format!(
            "Quest checkpoint placement mismatch in Wave {}",
            plan.wave_index
        )
    };
    let count = plan.enemies.len() as u64;
    let fixed = match placement["mode"].as_str() {
        Some("fixed")
            if placement["slots"]
                .as_object()
                .is_some_and(|slots| slots.len() as u64 == count) =>
        {
            true
        }
        Some("auto")
            if placement["min_count"]
                .as_u64()
                .zip(placement["max_count"].as_u64())
                .is_some_and(|(min, max)| (min..=max).contains(&count)) =>
        {
            false
        }
        _ => return Err(bad()),
    };
    if count == 0 || count > u64::from(BOARD_SIZE) {
        return Err(bad());
    }
    if plan
        .enemies
        .iter()
        .filter(|enemy| enemy.bosstype != 0)
        .count()
        > crate::quest::placement::MAX_BOSSES_PER_WAVE
    {
        return Err(bad());
    }
    let mut occupied = OccupiedSlots::default();
    for enemy in &plan.enemies {
        let id = &enemy.identity;
        if id.character_instance_id == 0
            || !instances.insert(id.character_instance_id)
            || id.occupied_slots.iter().any(|&slot| !occupied.insert(slot))
        {
            return Err(bad());
        }
        let mut slots = vec![id.formation_slot_id];
        let source = match (fixed, enemy.source_candidate_index) {
            (true, 0) => {
                let slot = id.formation_slot_id.to_string();
                let source = &placement["slots"][&slot];
                let multi: Vec<u8> = Vec::<u8>::deserialize(&source["multi"]).map_err(|_| bad())?;
                slots.extend(multi);
                slots.sort_unstable();
                source
            }
            (false, index) if index != 0 => &placement["candidates"][index - 1],
            _ => return Err(bad()),
        };
        let drops = BTreeMap::<String, Drop>::deserialize(&source["drop"]).map_err(|_| bad())?;
        if source["id"].as_u64() != Some(u64::from(id.enemy_id))
            || slots != id.occupied_slots
            || drops != enemy.drop
            || read_bosstype(source)? != enemy.bosstype
        {
            return Err(bad());
        }
    }
    Ok(())
}

fn validate_enemy_states(states: &Value, plan: &WavePlan) -> Result<(), String> {
    let bad = "Quest checkpoint enemy states do not match the saved placement";
    let states = Vec::<EnemyIdentity>::deserialize(states).map_err(|_| bad)?;
    let mut instances = BTreeSet::new();
    if states.len() != plan.enemies.len()
        || states.iter().any(|state| {
            !instances.insert(state.character_instance_id)
                || !plan.enemies.iter().any(|enemy| enemy.identity == *state)
        })
    {
        return Err(bad.into());
    }
    Ok(())
}
