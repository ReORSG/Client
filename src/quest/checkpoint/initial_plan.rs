use super::{EnemyIdentity, PlannedEnemy, WavePlan};
use crate::{
    quest::{
        metadata::Metadata,
        runtime::{PANEL_COUNT, Panel, placement::BOARD_SIZE},
    },
    serialization::json::{self, canonical_u32},
};
use game_logic::pseudorandom::Random;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

pub struct InitialPlan {
    pub waves: Vec<WavePlan>,
    pub panels: [Panel; PANEL_COUNT],
    pub random: Random,
    pub guaranteed_drop_reserved: bool,
}

fn enemy(
    source: &Value,
    slot: u8,
    index: Option<usize>,
    instance: &mut u32,
) -> Result<PlannedEnemy, String> {
    let id = u32::deserialize(&source["id"]).map_err(|_| "Invalid initial enemy ID")?;
    let mut occupied_slots = vec![slot];
    if index.is_none() {
        occupied_slots.extend(
            Vec::<u8>::deserialize(&source["multi"]).map_err(|_| "Invalid enemy occupancy")?,
        );
        occupied_slots.sort_unstable();
    }
    let planned = PlannedEnemy {
        identity: EnemyIdentity {
            character_instance_id: *instance,
            enemy_id: id,
            formation_slot_id: slot,
            occupied_slots,
        },
        drop: serde::Deserialize::deserialize(&source["drop"])
            .map_err(|_| "Invalid enemy drops")?,
        bosstype: super::placement::read_bosstype(source)?,
        // The persisted candidate number is the source offset plus one; zero denotes fixed placement.
        source_candidate_index: index.map_or(0, |offset| offset + 1),
    };
    *instance = instance
        .checked_add(1)
        .ok_or("Quest enemy instance overflow")?;
    Ok(planned)
}

/// Plans all Waves before drawing the five panels. Inputs belong to the verified Quest catalog.
pub fn plan_initial_waves(
    definition: &str,
    seed: u64,
    mut instance: u32,
) -> Result<InitialPlan, String> {
    let quest: Value = json::parse(definition)?;
    let metadata = Metadata::from_quest(&quest)?;
    let wave_count = quest
        .as_object()
        .ok_or("Invalid Quest definition")?
        .keys()
        .filter(|key| key.starts_with("wave"))
        .count();
    if wave_count == 0 || instance == 0 {
        return Err("Missing Quest Wave or starting instance ID".into());
    }
    let mut random = Random::new(seed);
    let mut waves = Vec::new();
    let mut instances = BTreeSet::new();
    for index in 1..=wave_count {
        let wave_index = u32::try_from(index).map_err(|_| "Quest Wave index overflow")?;
        let placement = &quest[format!("wave{index}")]["placement"];
        let enemies = match placement["mode"].as_str() {
            Some("fixed") => {
                let mut enemies = Vec::new();
                for (key, source) in placement["slots"]
                    .as_object()
                    .ok_or("Missing fixed slots")?
                {
                    let slot =
                        u8::try_from(canonical_u32(key)?).map_err(|_| "Invalid fixed slot")?;
                    enemies.push((slot, source));
                }
                enemies.sort_by_key(|(slot, _)| *slot);
                enemies
                    .into_iter()
                    .map(|(slot, source)| enemy(source, slot, None, &mut instance))
                    .collect::<Result<_, _>>()?
            }
            Some("auto") => {
                let source = placement["candidates"]
                    .as_array()
                    .ok_or("Missing auto candidates")?;
                let min =
                    u8::deserialize(&placement["min_count"]).map_err(|_| "Invalid auto minimum")?;
                let max =
                    u8::deserialize(&placement["max_count"]).map_err(|_| "Invalid auto maximum")?;
                let bound = u32::try_from(source.len()).map_err(|_| "Too many auto candidates")?;
                if min == 0 || min > max || max > BOARD_SIZE || bound == 0 {
                    return Err("Invalid Quest auto placement".into());
                }
                // N = min + UniformInteger(0, max - min); then draw N candidates and N slots.
                let count = u32::from(min) + random.next_bounded(u32::from(max - min) + 1);
                let chosen: Vec<_> = (0..count)
                    .map(|_| random.next_bounded(bound) as usize)
                    .collect();
                let mut available: Vec<_> = (1..=BOARD_SIZE).collect();
                chosen
                    .into_iter()
                    .map(|index| {
                        let slot =
                            available.remove(random.next_bounded(available.len() as u32) as usize);
                        enemy(&source[index], slot, Some(index), &mut instance)
                    })
                    .collect::<Result<_, _>>()?
            }
            _ => return Err("Invalid Quest placement mode".into()),
        };
        let plan = WavePlan {
            wave_index,
            enemies,
        };
        super::placement::validate_wave(&plan, placement, &mut instances)?;
        waves.push(plan);
    }
    let mut reserved = false;
    if let Some(last) = waves.last() {
        for enemy in &last.enemies {
            let object = metadata
                .enemy(enemy.identity.enemy_id)
                .ok_or("Missing Quest enemy metadata")?;
            reserved |= super::drop_runtime::allows_guaranteed_drop(object.objecttype)
                && super::drop_runtime::has_guaranteed_drop(enemy);
        }
    }
    let panels = std::array::from_fn(|_| Panel::draw(&mut random));
    Ok(InitialPlan {
        waves,
        panels,
        random,
        guaranteed_drop_reserved: reserved,
    })
}
