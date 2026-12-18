use std::collections::BTreeMap;

use super::{PlacedCombatant, RestoredWave};
use crate::assets::{ability_source::Magnitude, game_assets::Sources};
use crate::quest::runtime::queue::Side;
use game_logic::pseudorandom::Random;

#[derive(Clone, Copy)]
pub(super) struct Heal {
    rate: f32,
    probability: f32,
    friend: bool,
    on_knockout: bool,
}

pub(super) type HealingAbilities = BTreeMap<u32, Heal>;

#[derive(serde::Serialize)]
pub(super) struct HealEvent {
    source_instance_id: u32,
    pub(super) target_instance_id: u32,
    ability_id: u32,
    hp_gain: f32,
    hp: f32,
}

pub(super) fn from_sources(sources: &Sources) -> HealingAbilities {
    sources
        .abilities
        .iter()
        .filter_map(|(&id, source)| {
            let (friend, on_knockout) = match (source.effect.as_str(), source.condition.as_str()) {
                ("FRIEND_HEAL_HP", "PERIODIC") => (true, false),
                ("SELF_HEAL_HP", "PERIODIC") => (false, false),
                ("FRIEND_HEAL_HP", "ON_SELF_KO") => (true, true),
                _ => return None,
            };
            let values = source.battle_values()?;
            let Magnitude::RecoveryRate(rate) = values.magnitude? else {
                return None;
            };
            Some((
                id,
                Heal {
                    rate,
                    probability: values.probability_if_required?,
                    friend,
                    on_knockout,
                },
            ))
        })
        .collect()
}

impl RestoredWave {
    pub(super) fn evaluate_knockout_abilities(&mut self, fallen: u32, side: Side) {
        self.evaluate_knockout(fallen, side, None)
            .expect("knockout without a counter cannot fail");
    }

    pub(super) fn evaluate_knockout(
        &mut self,
        fallen: u32,
        side: Side,
        normal: Option<(&super::NormalAction, &Sources)>,
    ) -> Result<Option<super::normal_counter::NormalCounterResult>, game_logic::Error> {
        let Some(holder) = self
            .roster
            .combatants(side)
            .iter()
            .position(|placed| placed.instance_id == fallen)
        else {
            return Ok(None);
        };
        let states = &self.roster.combatants(side)[holder]
            .battle
            .actor
            .ability_states;
        let counter_slot = normal.and_then(|(_, sources)| {
            states.iter().position(|state| {
                sources
                    .abilities
                    .get(&state.ability_id)
                    .is_some_and(|source| {
                        source.effect == "SELF_COUNTER"
                            && source.condition == "ON_SELF_KO"
                            && !state.activated_this_turn
                            && state.activation_count < u32::MAX
                    })
            })
        });
        let mut counter = None;
        for slot in 0..states.len() {
            if let Some((action, sources)) = normal.filter(|_| counter_slot == Some(slot)) {
                counter = self.resolve_counter(
                    action,
                    fallen,
                    super::normal_counter::CounterKind::Knockout(slot),
                    sources,
                )?;
            } else {
                self.evaluate_knockout_slot(side, holder, slot);
            }
        }
        Ok(counter)
    }

    fn evaluate_knockout_slot(&mut self, side: Side, holder: usize, slot: usize) {
        let (roster, opponents) = self.roster.sides_mut(side);
        let state = &mut roster[holder].battle.actor.ability_states[slot];
        if let Some(&correction) = self.knockout_stats.get(&state.ability_id) {
            if !state.activated_this_turn
                && self.controls.random.probability(correction.probability)
            {
                state.activated_this_turn = true;
                state.activation_count = state.activation_count.saturating_add(1);
                let targets = if correction.friend { roster } else { opponents };
                correction.apply(targets, &mut self.controls.random);
            }
        } else {
            apply_heals(
                roster,
                holder,
                slot..slot + 1,
                true,
                &self.healing_abilities,
                &mut self.controls.random,
                &mut self.action_heals,
            );
        }
    }

    pub(super) fn evaluate_periodic_heals(&mut self) {
        self.turn_heals.clear();
        let allies = &mut self.roster.allies;
        let mut candidates: Vec<_> = allies
            .iter()
            .enumerate()
            .filter(|(_, placed)| {
                placed.battle.actor.hp.current_hp > 0.0
                    && placed.battle.actor.ability_states.iter().any(|state| {
                        !state.activated_this_turn
                            && self
                                .healing_abilities
                                .get(&state.ability_id)
                                .is_some_and(|heal| !heal.on_knockout)
                    })
            })
            .map(|(index, _)| index)
            .collect();
        candidates.sort_by_key(|&index| {
            (
                allies[index].battle.timing.speed_current,
                allies[index].formation_slot,
            )
        });
        // Quest allies have unique Formation cells and enemy definitions have no Ability slots.
        for holder in candidates {
            let slots = 0..allies[holder].battle.actor.ability_states.len();
            apply_heals(
                allies,
                holder,
                slots,
                false,
                &self.healing_abilities,
                &mut self.controls.random,
                &mut self.turn_heals,
            );
        }
    }
}

fn apply_heals(
    allies: &mut [PlacedCombatant],
    holder: usize,
    slots: std::ops::Range<usize>,
    on_knockout: bool,
    abilities: &HealingAbilities,
    random: &mut Random,
    events: &mut Vec<HealEvent>,
) {
    for slot in slots {
        let state = &mut allies[holder].battle.actor.ability_states[slot];
        let Some(heal) = abilities
            .get(&state.ability_id)
            .filter(|heal| heal.on_knockout == on_knockout)
        else {
            continue;
        };
        if state.activated_this_turn || !random.probability(heal.probability) {
            continue;
        }
        state.activation_count = state.activation_count.saturating_add(1);
        state.activated_this_turn = true;
        let ability_id = state.ability_id;
        let target = if heal.friend {
            allies
                .iter()
                .enumerate()
                .filter(|(_, placed)| placed.battle.actor.hp.current_hp > 0.0)
                .min_by(|(_, a), (_, b)| {
                    let a_hp = &a.battle.actor.hp;
                    let b_hp = &b.battle.actor.hp;
                    (a_hp.current_hp / a_hp.max_hp)
                        .total_cmp(&(b_hp.current_hp / b_hp.max_hp))
                        .then(a_hp.current_hp.total_cmp(&b_hp.current_hp))
                        .then(a.formation_slot.cmp(&b.formation_slot))
                })
                .map(|(index, _)| index)
        } else {
            Some(holder)
        };
        let Some(target) = target else {
            continue;
        };
        let source_instance_id = allies[holder].instance_id;
        let recipient = &mut allies[target];
        let hp = &mut recipient.battle.actor.hp;
        let before = hp.current_hp;
        // Recovery = min(max HP × recovery rate, max HP).
        hp.heal((hp.max_hp * heal.rate).min(hp.max_hp));
        events.push(HealEvent {
            source_instance_id,
            target_instance_id: recipient.instance_id,
            ability_id,
            // Actual HP gain = clamped HP after recovery − HP before recovery.
            hp_gain: hp.current_hp - before,
            hp: hp.current_hp,
        });
    }
}
