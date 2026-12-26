use super::{PlannedEnemy, WavePlan};
use crate::quest::checkpoint::{DropHistory, drop_runtime};
use crate::quest::data::{F32Bits, MAX_DROP_SLOTS};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

struct Enemy<'a> {
    plan: &'a PlannedEnemy,
    evaluated_at: Option<usize>,
}

pub(super) fn validate(
    snapshot: &Value,
    plans: &[WavePlan],
    resume: u32,
) -> Result<DropHistory, String> {
    let mut enemies = BTreeMap::new();
    for plan in plans {
        for enemy in &plan.enemies {
            enemies.insert(
                (plan.wave_index, enemy.identity.formation_slot_id),
                Enemy {
                    plan: enemy,
                    evaluated_at: None,
                },
            );
        }
    }

    if snapshot
        .get("final_wave_guaranteed_drop_reserved")
        .is_some()
        || snapshot.get("final_wave_guaranteed_drop_claimed").is_some()
    {
        return Err("Obsolete Quest drop reservation flags".into());
    }
    let history = DropHistory::deserialize(snapshot).map_err(|error| error.to_string())?;
    if history.drop_slot_count != history.drop_results.len()
        || history.drop_slot_count > MAX_DROP_SLOTS
    {
        return Err("Invalid Quest checkpoint drop slot count".into());
    }
    let mut last_wave = 0;
    let mut last_initial_position = 0;
    for (index, record) in history.drop_evaluated_enemies.iter().enumerate() {
        if record.wave_index == resume {
            if record.enemy_position <= last_initial_position {
                return Err("Invalid Quest initial HP-zero reward order".into());
            }
            last_initial_position = record.enemy_position;
        }
        let enemy = enemies
            .get_mut(&(record.wave_index, record.enemy_position))
            .filter(|enemy| {
                record.wave_index >= last_wave
                    && record.wave_index <= resume
                    && enemy.evaluated_at.is_none()
            })
            .ok_or("Invalid or duplicate Quest evaluated enemy")?;
        enemy.evaluated_at = Some(index);
        last_wave = record.wave_index;
    }
    validate_initial_zero_hp(&snapshot["enemy_states"], &enemies, resume)?;
    validate_results(&history, &enemies, drop_runtime::boss_slot_limit(plans))?;
    Ok(history)
}

fn validate_initial_zero_hp(
    states: &Value,
    enemies: &BTreeMap<(u32, u8), Enemy<'_>>,
    resume: u32,
) -> Result<(), String> {
    let states = states
        .as_array()
        .ok_or("Missing saved Quest enemy states")?;
    for enemy in states {
        let hp = F32Bits::deserialize(&enemy["state"]["hp"]).map_err(|error| error.to_string())?;
        let position =
            u8::deserialize(&enemy["formation_slot_id"]).map_err(|error| error.to_string())?;
        let evaluated = enemies
            .get(&(resume, position))
            .is_some_and(|enemy| enemy.evaluated_at.is_some());
        match (hp.value() == 0.0, evaluated) {
            (true, false) => {
                return Err(format!(
                    "Missing initial HP-zero reward entry for Wave {resume}, slot {position}"
                ));
            }
            (false, true) => {
                return Err(format!(
                    "Unexpected reward entry for a living initial enemy in Wave {resume}, slot {position}"
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_results(
    history: &DropHistory,
    enemies: &BTreeMap<(u32, u8), Enemy<'_>>,
    boss_limit: usize,
) -> Result<(), String> {
    let invalid = "Invalid Quest checkpoint drop result";
    let mut last_index = None;
    let mut recorded_bosses = BTreeSet::new();
    let mut normal_count = 0;
    for result in &history.drop_results {
        let key = (result.wave_index, result.enemy_position);
        let enemy = enemies.get(&key).ok_or(invalid)?;
        let index = enemy.evaluated_at.ok_or(invalid)?;
        let drop = enemy
            .plan
            .drop
            .get(&result.item_id.to_string())
            .ok_or(invalid)?;
        if last_index.is_some_and(|last| index <= last)
            || !drop.is_valid()
            || drop.count != result.count
            || drop.probability == 0.0
        {
            return Err(invalid.into());
        }
        last_index = Some(index);
        if enemy.plan.bosstype != 0 {
            recorded_bosses.insert(key);
        } else {
            normal_count += 1;
        }
    }
    let expected_bosses: BTreeSet<_> = history
        .drop_evaluated_enemies
        .iter()
        .map(|record| (record.wave_index, record.enemy_position))
        .filter(|key| enemies[key].plan.bosstype != 0)
        .take(boss_limit)
        .collect();
    if normal_count > MAX_DROP_SLOTS - boss_limit || recorded_bosses != expected_bosses {
        return Err("Invalid Quest checkpoint drop class allocation".into());
    }
    Ok(())
}
