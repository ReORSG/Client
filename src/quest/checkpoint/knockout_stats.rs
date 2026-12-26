use std::collections::BTreeMap;

use super::PlacedCombatant;
use crate::assets::{ability_source::Magnitude, game_assets::Sources};
use game_logic::{
    pseudorandom::{Random, shuffle},
    status_abnormality,
};

#[derive(Clone, Copy)]
pub(super) struct Correction {
    pub(super) probability: f32,
    pub(super) friend: bool,
    all: bool,
    attack: bool,
    amount: f32,
}

pub(super) type KnockoutStats = BTreeMap<u32, Correction>;

pub(super) fn from_sources(sources: &Sources) -> KnockoutStats {
    sources
        .abilities
        .iter()
        .filter_map(|(&id, source)| {
            if source.condition != "ON_SELF_KO" {
                return None;
            }
            let (friend, all, attack) = match source.effect.as_str() {
                "FRIEND_ONE_BUFF_ATK" => (true, false, true),
                "FRIEND_ONE_BUFF_DEF" => (true, false, false),
                "ALL_FRIEND_BUFF_ATK" => (true, true, true),
                "ALL_FRIEND_BUFF_DEF" => (true, true, false),
                "ENEMY_ONE_DEBUFF_ATK" => (false, false, true),
                "ENEMY_ONE_DEBUFF_DEF" => (false, false, false),
                "ALL_ENEMY_DEBUFF_ATK" => (false, true, true),
                "ALL_ENEMY_DEBUFF_DEF" => (false, true, false),
                _ => return None,
            };
            let values = source.battle_values()?;
            let Magnitude::StatCorrection(amount) = values.magnitude? else {
                return None;
            };
            Some((
                id,
                Correction {
                    probability: values.probability_if_required?,
                    friend,
                    all,
                    attack,
                    amount,
                },
            ))
        })
        .collect()
}

impl Correction {
    pub(super) fn apply(self, roster: &mut [PlacedCombatant], random: &mut Random) {
        let mut targets: Vec<_> = roster
            .iter_mut()
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .collect();
        targets.sort_by_key(|placed| placed.formation_slot);
        if !self.all {
            shuffle(&mut targets, random);
            targets.truncate(1);
        }
        for target in targets {
            let actor = &mut target.battle.actor;
            let buff = &mut actor.buff_debuff_effect;
            let value = match (self.friend, self.attack) {
                (true, true) => &mut buff.attack_buff,
                (true, false) => &mut buff.defense_buff,
                (false, true) => &mut buff.attack_debuff,
                (false, false) => &mut buff.defense_debuff,
            };
            // Accumulated stat effect = previous effect + normalized per-Ability amount.
            *value += self.amount;
            status_abnormality::update_buff_state(actor);
        }
    }
}
