use super::{NormalAction, RestoredWave, skill_reactions::ReactionCandidate};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, formation::Position, model::AbilityEffectID, pseudorandom::shuffle};

impl RestoredWave {
    pub(super) fn normal_taunt_origin(
        &mut self,
        action: &NormalAction,
        sources: &Sources,
    ) -> Result<Option<Position>, Error> {
        let (attackers, defenders) = self.roster.sides_mut(action.side);
        let attacker = &mut attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor;
        let ignore = super::normal_evasion::roll(
            attacker,
            "IGNORE_ENEMY_TAUNT",
            "ON_ATTACK",
            sources,
            &mut self.controls.random,
        );
        if ignore.is_some() {
            super::normal_evasion::mark(attacker, ignore);
            return Ok(None);
        }
        let mut candidates = Vec::new();
        let effect = AbilityEffectID::DrawAggro;
        for (index, holder) in defenders.iter().enumerate() {
            if let Some(candidate) = ReactionCandidate::for_actor(&holder.battle, effect, sources)?
            {
                candidates.push((Position::new(holder.formation_slot)?, index, candidate));
            }
        }
        candidates.sort_unstable_by_key(|candidate| candidate.0);
        shuffle(&mut candidates, &mut self.controls.random);
        let Some((position, index, candidate)) = candidates.first() else {
            return Ok(None);
        };
        if let Some(origin) = candidate.roll(&mut self.controls.random) {
            origin.mark(&mut defenders[*index].battle, effect);
            return Ok(Some(*position));
        }
        Ok(None)
    }

    pub(super) fn normal_priority_origin(
        &mut self,
        action: &NormalAction,
        sources: &Sources,
    ) -> Result<Option<Position>, Error> {
        let (attackers, defenders) = match action.side {
            Side::Ally => (&mut self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&mut self.roster.enemies, &self.roster.allies),
        };
        let actor = &mut attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor;
        for state in &mut actor.ability_states {
            let Some(source) = sources.abilities.get(&state.ability_id) else {
                continue;
            };
            if state.activated_this_turn || source.condition != "ON_ATTACK" {
                continue;
            }
            let pinch = match source.effect.as_str() {
                "PRIORITIZE_PINCH_ENEMY" => true,
                "PRIORITIZE_DEF_DOWN_ENEMY" => false,
                _ => continue,
            };
            let mut candidates = defenders
                .iter()
                .filter(|placed| {
                    let target = &placed.battle.actor;
                    if target.hp.current_hp <= 0.0 {
                        return false;
                    }
                    // Pinch threshold: current HP × 4 <= maximum HP.
                    if pinch {
                        target.hp.current_hp * 4.0 <= target.hp.max_hp
                    } else {
                        target.buff_debuff_effect.defense_debuff > 0.0
                    }
                })
                .map(|placed| Position::new(placed.formation_slot))
                .collect::<Result<Vec<_>, _>>()?;
            if candidates.is_empty() {
                continue;
            }
            let probability = source
                .battle_values()
                .and_then(|values| values.probability_if_required)
                .ok_or(Error::InvalidValue("Quest target priority probability"))?;
            if !self.controls.random.probability(probability) {
                return Ok(None);
            }
            state.activated_this_turn = true;
            state.activation_count = state.activation_count.saturating_add(1);
            candidates.sort_unstable();
            shuffle(&mut candidates, &mut self.controls.random);
            return Ok(candidates.first().copied());
        }
        Ok(None)
    }
}
