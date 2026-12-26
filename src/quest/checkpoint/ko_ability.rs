use std::collections::BTreeMap;

use super::{PlacedCombatant, RestoredWave};
use crate::assets::{ability_source::Magnitude, game_assets::Sources};
use crate::quest::runtime::queue::Side;

pub(super) type KoAbilities = BTreeMap<u32, (f32, f32)>;

pub(super) fn from_sources(sources: &Sources) -> KoAbilities {
    sources
        .abilities
        .iter()
        .filter_map(|(&id, source)| {
            if source.condition != "SCALE_WITH_ALLY_KO_COUNT" {
                return None;
            }
            let Magnitude::StatCorrection(rate) = source.battle_values()?.magnitude? else {
                return None;
            };
            match source.effect.as_str() {
                "SELF_BUFF_ATK" => Some((id, (rate, 0.0))),
                "SELF_BUFF_DEF" => Some((id, (0.0, rate))),
                _ => None,
            }
        })
        .collect()
}

pub(super) fn correction(placed: &PlacedCombatant, abilities: &KoAbilities) -> (f32, f32) {
    let (mut attack, mut defense) = (0.0, 0.0);
    for state in &placed.battle.actor.ability_states {
        if let Some(&(attack_rate, defense_rate)) = abilities.get(&state.ability_id) {
            // Stat correction = sum of confirmed KO counts × each Ability's per-stack rate.
            attack += state.ally_ko_stack_count as f32 * attack_rate;
            defense += state.ally_ko_stack_count as f32 * defense_rate;
        }
    }
    (attack, defense)
}

impl RestoredWave {
    pub(super) fn record_ally_ko(&mut self, fallen: u32, side: Side) {
        let roster = self.roster.combatants_mut(side);
        if let Some(actor) = roster
            .iter_mut()
            .find(|placed| placed.instance_id == fallen)
        {
            actor.battle.clear_special_skills();
        }
        for holder in roster.iter_mut().filter(|placed| {
            placed.instance_id != fallen && placed.battle.actor.hp.current_hp > 0.0
        }) {
            for state in &mut holder.battle.actor.ability_states {
                if self.ko_abilities.contains_key(&state.ability_id) {
                    state.ally_ko_stack_count = state.ally_ko_stack_count.saturating_add(1);
                    state.activation_count = state.activation_count.saturating_add(1);
                    state.activated_this_turn = true;
                }
            }
        }
    }
}
