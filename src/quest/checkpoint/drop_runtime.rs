use super::{
    DropHistory, DropResult, EvaluatedEnemy, PlacedCombatant, PlannedDrop, PlannedEnemy, WavePlan,
};
use crate::quest::data::MAX_DROP_SLOTS;
use game_logic::{Error, pseudorandom::Random};

pub(super) fn boss_slot_limit(plans: &[WavePlan]) -> usize {
    // Boss slots = min(4, number of bosses in the preselected plans).
    plans
        .iter()
        .flat_map(|wave| &wave.enemies)
        .filter(|enemy| enemy.bosstype != 0)
        .take(MAX_DROP_SLOTS)
        .count()
}

pub(super) fn evaluate_initial_knockouts(
    history: &mut DropHistory,
    plans: &[WavePlan],
    wave: u32,
    enemies: &[PlacedCombatant],
    random: &mut Random,
) -> Result<(), Error> {
    let mut defeated: Vec<_> = enemies
        .iter()
        .filter(|enemy| enemy.battle.actor.hp.current_hp == 0.0)
        .collect();
    defeated.sort_unstable_by_key(|enemy| enemy.formation_slot);
    for enemy in defeated {
        evaluate_enemy(history, plans, wave, enemy.instance_id, random)?;
    }
    Ok(())
}

pub(super) fn evaluate_enemy(
    history: &mut DropHistory,
    plans: &[WavePlan],
    wave: u32,
    instance_id: u32,
    random: &mut Random,
) -> Result<(), Error> {
    let enemy = plans
        .iter()
        .find(|plan| plan.wave_index == wave)
        .and_then(|plan| {
            plan.enemies
                .iter()
                .find(|enemy| enemy.identity.character_instance_id == instance_id)
        })
        .ok_or(Error::InvalidFormation)?;
    let key = EvaluatedEnemy {
        wave_index: wave,
        enemy_position: enemy.identity.formation_slot_id,
    };
    if history.drop_evaluated_enemies.contains(&key) {
        return Ok(());
    }
    let boss = enemy.bosstype != 0;
    let boss_limit = boss_slot_limit(plans);
    // Normal slots = 4 - boss slots. Used slots are the adopted records for this class.
    let limit = if boss {
        boss_limit
    } else {
        MAX_DROP_SLOTS - boss_limit
    };
    let used = history
        .drop_results
        .iter()
        .filter(|result| {
            plans
                .iter()
                .find(|wave| wave.wave_index == result.wave_index)
                .and_then(|wave| {
                    wave.enemies
                        .iter()
                        .find(|enemy| enemy.identity.formation_slot_id == result.enemy_position)
                })
                .is_some_and(|enemy| (enemy.bosstype != 0) == boss)
        })
        .count();
    if history.drop_results.len() < MAX_DROP_SLOTS
        && used < limit
        && let Some((item_id, drop)) = draw_candidate(enemy, random)?
    {
        history.drop_results.push(DropResult {
            wave_index: wave,
            enemy_position: key.enemy_position,
            item_id,
            count: drop.count,
        });
    }
    history.drop_slot_count = history.drop_results.len();
    history.drop_evaluated_enemies.push(key);
    Ok(())
}

fn draw_candidate<'a>(
    enemy: &'a PlannedEnemy,
    random: &mut Random,
) -> Result<Option<(u32, &'a PlannedDrop)>, Error> {
    let candidates = ordered_candidates(enemy)?;
    let sum: f64 = candidates
        .iter()
        .map(|(_, drop)| f64::from(drop.probability))
        .sum();
    if sum == 0.0 {
        return Ok(None);
    }
    let range = if enemy.bosstype != 0 {
        sum
    } else {
        sum.max(1.0)
    };
    // r = f64(f32(n) / 10000) * range; select the first cumulative weight above r.
    let unit = random.next_bounded(10_000) as f32 / 10_000.0_f32;
    let draw = f64::from(unit) * range;
    let mut cumulative = 0.0;
    Ok(candidates.into_iter().find(|(_, drop)| {
        cumulative += f64::from(drop.probability);
        draw < cumulative
    }))
}

fn ordered_candidates(enemy: &PlannedEnemy) -> Result<Vec<(u32, &PlannedDrop)>, Error> {
    let mut candidates = Vec::with_capacity(enemy.drop.len());
    for (item, drop) in &enemy.drop {
        let item = crate::serialization::json::canonical_u32(item)
            .map_err(|_| Error::InvalidValue("Quest drop ItemID"))?;
        if item == 0 || !drop.is_valid() {
            return Err(Error::InvalidValue("Quest drop candidate"));
        }
        candidates.push((item, drop));
    }
    // Canonical ItemIDs are unique. Numeric order determines PRNG consumption.
    candidates.sort_unstable_by_key(|(item, _)| *item);
    Ok(candidates)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quest::checkpoint::EnemyIdentity;

    fn enemy(id: u8, bosstype: u8, weights: &[(&str, f32)]) -> PlannedEnemy {
        PlannedEnemy {
            identity: EnemyIdentity {
                character_instance_id: u32::from(id),
                enemy_id: 10,
                formation_slot_id: id,
                occupied_slots: vec![id],
            },
            bosstype,
            source_candidate_index: 0,
            drop: weights
                .iter()
                .map(|&(id, probability)| {
                    (
                        id.to_owned(),
                        PlannedDrop {
                            probability,
                            count: 1,
                        },
                    )
                })
                .collect(),
        }
    }

    #[test]
    fn all_waves_reserve_boss_slots_and_skip_draws_when_either_class_is_full() {
        for boss_count in [0_u8, 1, 2, 4, 5] {
            let mut plans = vec![WavePlan {
                wave_index: 1,
                enemies: (1..=5).map(|id| enemy(id, 0, &[("1", 1.0)])).collect(),
            }];
            if boss_count != 0 {
                plans.push(WavePlan {
                    wave_index: 2,
                    enemies: (1..=boss_count)
                        .map(|slot| {
                            let mut boss = enemy(slot, 1, &[("2", 0.01)]);
                            boss.identity.character_instance_id += 5;
                            boss
                        })
                        .collect(),
                });
            }
            let mut history = DropHistory {
                drop_slot_count: 0,
                drop_results: vec![],
                drop_evaluated_enemies: vec![],
            };
            let mut random = Random::new(42);
            let mut expected = random.clone();
            for plan in &plans {
                for enemy in &plan.enemies {
                    evaluate_enemy(
                        &mut history,
                        &plans,
                        plan.wave_index,
                        enemy.identity.character_instance_id,
                        &mut random,
                    )
                    .unwrap();
                }
            }
            for _ in 0..4 {
                expected.next_bounded(10_000);
            }
            assert_eq!(random.state(), expected.state());
            assert_eq!(
                history.drop_evaluated_enemies.len(),
                usize::from(5 + boss_count)
            );
            assert_eq!(history.drop_slot_count, 4);
            assert_eq!(
                history
                    .drop_results
                    .iter()
                    .filter(|award| award.wave_index == 2)
                    .count(),
                usize::from(boss_count.min(4))
            );
        }
    }

    #[test]
    fn weighted_draw_uses_numeric_item_order_and_leaves_a_normal_miss_interval() {
        let weights = [("10", 0.25), ("2", 0.25), ("1", 0.0)];
        let ordinary = enemy(1, 0, &weights);
        let boss = enemy(1, 1, &weights);
        let empty = enemy(1, 0, &[("1", 0.0)]);
        for seed in 0..32 {
            let mut random = Random::new(seed);
            let mut expected = random.clone();
            assert!(draw_candidate(&empty, &mut random).unwrap().is_none());
            assert_eq!(random.state(), expected.state());
            let roll = expected.next_bounded(10_000);
            let expected_item = match roll {
                0..=2499 => Some(2),
                2500..=4999 => Some(10),
                _ => None,
            };
            assert_eq!(
                draw_candidate(&ordinary, &mut random)
                    .unwrap()
                    .map(|(item, _)| item),
                expected_item
            );
            assert_eq!(random.state(), expected.state());
            let roll = expected.next_bounded(10_000);
            let expected_boss_item = if roll < 5000 { 2 } else { 10 };
            assert_eq!(
                draw_candidate(&boss, &mut random)
                    .unwrap()
                    .map(|(item, _)| item),
                Some(expected_boss_item)
            );
            assert_eq!(random.state(), expected.state());
        }
    }
}
