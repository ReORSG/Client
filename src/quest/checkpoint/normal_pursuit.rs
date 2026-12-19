use super::{NormalAction, RestoredWave, SecondaryHitResult, skill_reactions::ReactionCandidate};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, model::AbilityEffectID, pseudorandom::shuffle};

impl RestoredWave {
    pub(super) fn resolve_normal_pursuit(
        &mut self,
        action: &NormalAction,
        original_id: u32,
        recipient_id: u32,
        sources: &Sources,
    ) -> Result<Option<SecondaryHitResult>, Error> {
        let active = self
            .active_normal
            .as_mut()
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if !active.pursuit_checked.insert(original_id) {
            return Ok(None);
        }
        let roster = self.roster.combatants(action.side);
        let mut candidates = Vec::new();
        let effect = AbilityEffectID::Pursuit;
        for holder in roster
            .iter()
            .filter(|holder| holder.instance_id != action.instance_id)
        {
            if let Some(candidate) = ReactionCandidate::for_actor(&holder.battle, effect, sources)?
            {
                candidates.push((holder.formation_slot, holder.instance_id, candidate));
            }
        }
        candidates.sort_by_key(|candidate| candidate.0);
        let mut random = self.controls.random.clone();
        shuffle(&mut candidates, &mut random);
        let Some((_, attacker_id, candidate)) = candidates.first() else {
            return Ok(None);
        };
        let Some(origin) = candidate.roll(&mut random) else {
            self.controls.random = random;
            return Ok(None);
        };
        let attacker_id = *attacker_id;
        let side = super::roster::opposing_side(action.side);
        let (attack, _) = self
            .effective_stats(attacker_id, action.side, sources)
            .map_err(|_| Error::InvalidValue("Quest pursuit attacker stats"))?;
        let (_, defense) = self
            .effective_stats(recipient_id, side, sources)
            .map_err(|_| Error::InvalidValue("Quest pursuit defender stats"))?;
        let damage = super::damage_math::secondary(attack, defense, &mut random)?;
        let (allies, defenders) = self.roster.sides_mut(action.side);
        let holder = allies
            .iter_mut()
            .find(|placed| placed.instance_id == attacker_id)
            .ok_or(Error::InvalidFormation)?;
        let recipient = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == recipient_id)
            .ok_or(Error::InvalidFormation)?;
        if action.side == Side::Ally {
            self.last_ally_attacker = holder.battle.actor.id;
        }
        let mut victim = recipient.battle.actor.clone();
        let previous_hp = victim.hp.current_hp;
        let (damage, display_options) = recipient.battle.hit_damage(damage);
        let resolved =
            super::damage_math::resolve_damage(&mut victim, damage, sources, &mut random)?;
        let remaining_hp = resolved.remaining_hp;
        let knocked_out = previous_hp > 0.0 && remaining_hp == 0.0;
        let covered = self.active_normal.as_ref().is_some_and(|active| {
            matches!(active.cover, super::normal_cover::Cover::Resolved(Some(_)))
        });
        let immediate_knockout = knocked_out && !covered;
        if side == Side::Enemy && immediate_knockout {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                self.wave_index,
                recipient_id,
                &mut random,
            )?;
        }
        if immediate_knockout {
            super::wave_actions::clear_incapacitated_actions(
                &mut self.queues,
                &mut self.reserved_skills,
                &mut self.controls.panels,
                recipient_id,
                &mut random,
            )?;
        }
        if knocked_out {
            recipient.battle.timing.enabled = false;
        }
        recipient.battle.actor = victim;
        let formation_slot = recipient.formation_slot;
        let (gx, gy) = crate::presentation::geometry::formation_grid(
            game_logic::formation::Position::new(formation_slot)?,
        );
        origin.mark(&mut holder.battle, effect);
        self.controls.random = random;
        if immediate_knockout {
            self.record_ally_ko(recipient_id, side);
            self.evaluate_knockout_abilities(recipient_id, side);
        } else if knocked_out && let Some(active) = &mut self.active_normal {
            active.cover_knocked_out = true;
        }
        Ok(Some(SecondaryHitResult {
            attacker_instance: attacker_id,
            target_instance: recipient_id,
            damage: resolved.damage.trunc(),
            hp_loss: resolved.hp_loss,
            remaining_hp,
            knocked_out: immediate_knockout,
            formation_slot,
            gx,
            gy,
            side_flag: action.side == Side::Enemy,
            options: display_options,
        }))
    }
}
