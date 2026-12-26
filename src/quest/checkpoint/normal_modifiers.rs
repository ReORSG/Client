use super::{NormalAction, RestoredWave};
use crate::assets::{ability_source::Magnitude, game_assets::Sources};
use game_logic::Error;

#[derive(Clone, Copy)]
pub(super) struct ActionModifiers {
    pub(super) attack: f32,
    pub(super) ignores_defense: bool,
}

impl Default for ActionModifiers {
    fn default() -> Self {
        Self {
            attack: 1.0,
            ignores_defense: false,
        }
    }
}

impl RestoredWave {
    pub(super) fn resolve_normal_action_modifiers(
        &mut self,
        action: &NormalAction,
        sources: &Sources,
    ) -> Result<ActionModifiers, Error> {
        let actor = &mut self
            .roster
            .find_mut(action.side, action.instance_id)
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor;
        let full_hp = actor.hp.current_hp == actor.hp.max_hp;
        let mut modifiers = ActionModifiers::default();
        for state in &mut actor.ability_states {
            let Some(source) = sources.abilities.get(&state.ability_id) else {
                continue;
            };
            let defense_ignore =
                source.effect == "IGNORE_ENEMY_DEF" && source.condition == "ON_ATTACK";
            let full_hp_damage = source.effect == "SELF_BUFF_NORMAL_ATTACK_DAMAGE"
                && source.condition == "ON_SELF_HP_FULL"
                && full_hp;
            if state.activated_this_turn || !(defense_ignore || full_hp_damage) {
                continue;
            }
            let Some(values) = source.battle_values() else {
                continue;
            };
            let Some(probability) = values.probability_if_required else {
                continue;
            };
            if !self.controls.random.probability(probability) {
                continue;
            }
            if defense_ignore {
                modifiers.ignores_defense = true;
            } else if let Some(Magnitude::NormalDamageMultiplier(multiplier)) = values.magnitude {
                modifiers.attack = multiplier;
            }
            state.activated_this_turn = true;
            state.activation_count = state.activation_count.saturating_add(1);
        }
        Ok(modifiers)
    }
}
