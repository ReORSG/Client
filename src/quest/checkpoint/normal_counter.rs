use super::{
    NormalAction, RestoredWave, normal_cover::Cover, normal_evasion,
    skill_reactions::roll_skill_reaction,
};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, model::AbilityEffectID};

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct SecondaryHitResult {
    pub attacker_instance: u32,
    pub target_instance: u32,
    pub damage: f32,
    pub hp_loss: f32,
    pub remaining_hp: f32,
    pub knocked_out: bool,
    pub formation_slot: u8,
    pub gx: u8,
    pub gy: u8,
    pub side_flag: bool,
    pub options: u32,
}
pub type NormalCounterResult = SecondaryHitResult;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum CounterKind {
    Ordinary,
    Evasion,
    Knockout(usize),
}

impl RestoredWave {
    /// Resolves the ordinary counter branch after a hit, evasion or blindness miss.
    pub fn resolve_normal_counter(
        &mut self,
        action: &NormalAction,
        defender_id: u32,
        sources: &Sources,
    ) -> Result<Option<NormalCounterResult>, Error> {
        self.resolve_counter(action, defender_id, CounterKind::Ordinary, sources)
    }

    pub(super) fn resolve_counter(
        &mut self,
        action: &NormalAction,
        defender_id: u32,
        kind: CounterKind,
        sources: &Sources,
    ) -> Result<Option<NormalCounterResult>, Error> {
        let active = self
            .active_normal
            .as_ref()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if active.counter_used
            || active.counter_checked.contains(&(defender_id, kind))
            || matches!(active.cover, Cover::Resolved(Some(_)))
        {
            return Ok(None);
        }
        let counter_side = super::roster::opposing_side(action.side);
        let (attack, _) = self
            .effective_stats(defender_id, counter_side, sources)
            .map_err(|_| Error::InvalidValue("Quest counter attacker stats"))?;
        let (_, defense) = self
            .effective_stats(action.instance_id, action.side, sources)
            .map_err(|_| Error::InvalidValue("Quest counter defender stats"))?;
        let (attackers, defenders) = self.roster.sides_mut(action.side);
        let attacker = attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let defender = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == defender_id)
            .ok_or(Error::InvalidFormation)?;
        let knockout_slot = match kind {
            CounterKind::Knockout(slot) => Some(slot),
            _ => None,
        };
        let defender_hp = defender.battle.actor.hp.current_hp;
        if attacker.battle.actor.hp.current_hp <= 0.0
            || if knockout_slot.is_some() {
                defender_hp != 0.0
                    || game_logic::status_abnormality::contains(
                        &defender.battle.actor,
                        game_logic::model::StatusAbnormalityID::Coma,
                    )
            } else {
                defender_hp <= 0.0
            }
        {
            return Ok(None);
        }
        let effect = match kind {
            CounterKind::Ordinary | CounterKind::Knockout(_) => "SELF_COUNTER",
            CounterKind::Evasion => "SELF_EVADE_COUNTER",
        };
        let ordinary = kind == CounterKind::Ordinary;
        let ordinary_formula = kind != CounterKind::Evasion;
        if ordinary_formula
            && defender
                .battle
                .skill_reaction_used_effects
                .contains(&AbilityEffectID::Counter)
        {
            return Ok(None);
        }
        let skill_rate = if ordinary {
            defender
                .battle
                .skill_reaction_rate(AbilityEffectID::Counter, sources)?
        } else {
            None
        };
        if knockout_slot.is_none()
            && skill_rate.is_none()
            && !defender.battle.actor.ability_states.iter().any(|state| {
                sources
                    .abilities
                    .get(&state.ability_id)
                    .is_some_and(|source| {
                        source.effect == effect && source.condition == "ON_ENEMY_ATTACK"
                    })
            })
        {
            return Ok(None);
        }
        let mut random = self.controls.random.clone();
        let skill_counter = skill_rate.is_some_and(|rate| roll_skill_reaction(rate, &mut random));
        let equipped_counter = if let Some(slot) = knockout_slot {
            sources
                .abilities
                .get(&defender.battle.actor.ability_states[slot].ability_id)
                .filter(|source| source.effect == effect && source.condition == "ON_SELF_KO")
                .filter(|source| {
                    normal_evasion::roll_slot(&defender.battle.actor, slot, source, &mut random)
                })
                .map(|_| slot)
        } else if skill_counter {
            None
        } else {
            normal_evasion::roll(
                &defender.battle.actor,
                effect,
                "ON_ENEMY_ATTACK",
                sources,
                &mut random,
            )
        };
        let counter = skill_counter || equipped_counter.is_some();
        let disabled = if counter && ordinary_formula {
            normal_evasion::roll(
                &attacker.battle.actor,
                "IGNORE_ENEMY_COUNTER",
                "ON_ATTACK",
                sources,
                &mut random,
            )
        } else {
            None
        };
        let active = self
            .active_normal
            .as_mut()
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if !counter || disabled.is_some() {
            normal_evasion::mark(&mut attacker.battle.actor, disabled);
            active.counter_checked.insert((defender_id, kind));
            self.controls.random = random;
            return Ok(None);
        }
        if action.side == Side::Enemy {
            self.last_ally_attacker = defender.battle.actor.id;
        }
        let (damage, display_options) = attacker.battle.hit_damage(super::damage_math::secondary(
            attack,
            defense,
            &mut random,
        )?);
        let mut victim = attacker.battle.actor.clone();
        let resolved =
            super::damage_math::resolve_damage(&mut victim, damage, sources, &mut random)?;
        let remaining_hp = resolved.remaining_hp;
        let knocked_out = remaining_hp == 0.0;
        if knocked_out && action.side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                self.wave_index,
                action.instance_id,
                &mut random,
            )?;
        }
        if knocked_out {
            super::wave_actions::clear_incapacitated_actions(
                &mut self.queues,
                &mut self.reserved_skills,
                &mut self.controls.panels,
                action.instance_id,
                &mut random,
            )?;
            attacker.battle.timing.enabled = false;
        }
        attacker.battle.actor = victim;
        normal_evasion::mark(&mut defender.battle.actor, equipped_counter);
        if ordinary_formula {
            defender
                .battle
                .skill_reaction_used_effects
                .insert(AbilityEffectID::Counter);
        }
        active.counter_used = true;
        active.counter_knocked_out_attacker = knocked_out;
        self.controls.random = random;
        let formation_slot = attacker.formation_slot;
        let (gx, gy) = crate::presentation::geometry::formation_grid(
            game_logic::formation::Position::new(formation_slot)?,
        );
        if knocked_out {
            self.record_ally_ko(action.instance_id, action.side);
            self.evaluate_knockout_abilities(action.instance_id, action.side);
        }
        Ok(Some(NormalCounterResult {
            attacker_instance: defender_id,
            target_instance: action.instance_id,
            damage: resolved.damage.trunc(),
            hp_loss: resolved.hp_loss,
            remaining_hp,
            knocked_out,
            formation_slot,
            gx,
            gy,
            side_flag: action.side == Side::Ally,
            options: display_options,
        }))
    }
}
