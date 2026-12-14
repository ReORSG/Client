use super::RestoredWave;
use crate::quest::runtime::{order, queue::Side, status};
use game_logic::{Error, model::StatusAbnormalityID, status_abnormality};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReactionKind {
    Poison,
    Wake,
}

pub struct PendingTurnReaction {
    pub instance_id: u32,
    pub woke: bool,
    pub poison_damage: f32,
    pub released_statuses: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub struct PoisonOutcome {
    pub instance_id: u32,
    pub side: Side,
    pub damage: f32,
    pub hp: f32,
    pub knocked_out: bool,
}

impl PoisonOutcome {
    pub fn battle_record(&self) -> serde_json::Value {
        const POISON_OPTIONS: u32 = 2;
        serde_json::json!({
            "instance_id": self.instance_id,
            "target_instance": self.instance_id,
            "attacker_instance": null,
            "ally": self.side == Side::Ally,
            "damage": self.damage,
            "display_damage": self.damage.trunc(),
            "hp": self.hp,
            "remaining_hp": self.hp,
            "knocked_out": self.knocked_out,
            "options": POISON_OPTIONS,
            "status_mask": status::reference_mask(StatusAbnormalityID::Poison),
        })
    }
}

impl RestoredWave {
    fn require_next_turn_reaction(&self, instance: u32, kind: ReactionKind) -> Result<(), Error> {
        if self.pending_turn_reactions.first() != Some(&(instance, kind)) {
            return Err(Error::InvalidValue("Quest turn reaction is out of order"));
        }
        Ok(())
    }

    fn finish_turn_update_if_ready(&mut self) {
        if self.pending_turn_reactions.is_empty() {
            self.evaluate_periodic_heals();
            // begin_turn_update checks the increment before making any state changes.
            self.current_turn += 1;
        }
    }

    pub(super) fn reset_turn_ability_flags(&mut self) {
        for placed in self
            .roster
            .allies
            .iter_mut()
            .chain(&mut self.roster.enemies)
        {
            placed.battle.skill_reaction_used_effects.clear();
            for state in &mut placed.battle.actor.ability_states {
                state.activated_this_turn = false;
            }
        }
    }

    pub fn begin_forced_turn(&mut self) -> Result<Option<Vec<PendingTurnReaction>>, Error> {
        if !self.controls.play_time_enabled
            || !self.accepts_action_registration()
            || self.active_normal.is_some()
            || self.active_skill.is_some()
            || !self.pending_turn_reactions.is_empty()
            || !self.queues.normal().is_empty()
            || !self.queues.skills().is_empty()
            || self.living_wave_sides()? != (true, true)
        {
            return Ok(None);
        }
        let awake = |actor: &game_logic::model::CharacterBattle| {
            actor.hp.current_hp > 0.0
                && !status_abnormality::contains(actor, StatusAbnormalityID::Coma)
        };
        // The living-side check guarantees the set contains at least one ally.
        if self
            .roster
            .allies
            .iter()
            .any(|ally| awake(&ally.battle.actor))
        {
            return Ok(None);
        }
        for placed in &self.roster.enemies {
            let actor = &placed.battle.actor;
            let enemy = self
                .metadata
                .enemy(actor.id)
                .ok_or(Error::InvalidValue("Quest Wave enemy metadata"))?;
            if enemy.objecttype == 0 && enemy.attack as f32 > 0.0 && awake(actor) {
                return Ok(None);
            }
        }
        self.update_turn(None, true).map(Some)
    }

    pub fn resolve_turn_wake(&mut self, reaction: &mut PendingTurnReaction) -> Result<bool, Error> {
        if !reaction.woke {
            return Ok(false);
        }
        self.require_next_turn_reaction(reaction.instance_id, ReactionKind::Wake)?;
        let updated = self.apply_turn_wake(reaction)?;
        self.pending_turn_reactions.remove(0);
        self.finish_turn_update_if_ready();
        Ok(updated)
    }

    fn apply_turn_wake(&mut self, reaction: &mut PendingTurnReaction) -> Result<bool, Error> {
        if self.is_retired(reaction.instance_id) {
            reaction.woke = false;
            return Ok(false);
        }
        let living = self
            .roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .filter(|target| target.battle.actor.hp.current_hp > 0.0)
            .count();
        let battle = &mut self
            .roster
            .allies
            .iter_mut()
            .chain(&mut self.roster.enemies)
            .find(|target| target.instance_id == reaction.instance_id)
            .ok_or(Error::InvalidFormation)?
            .battle;
        if battle.actor.hp.current_hp == 0.0
            || status_abnormality::contains(&battle.actor, StatusAbnormalityID::Coma)
        {
            reaction.woke = false;
            return Ok(false);
        }
        let mut random = self.controls.random.clone();
        let wait = order::rewait(
            battle.timing.speed_current,
            living,
            battle.actor.attack,
            &mut random,
        )?;
        battle.timing.set(wait)?;
        battle.timing.enabled = true;
        reaction.woke = false;
        self.controls.random = random;
        Ok(true)
    }

    /// Re-evaluates a pending tick against the target's state when the reaction runs.
    pub fn resolve_turn_poison(
        &mut self,
        reaction: &mut PendingTurnReaction,
        retired: bool,
    ) -> Result<Option<PoisonOutcome>, Error> {
        if reaction.poison_damage == 0.0 {
            return Ok(None);
        }
        self.require_next_turn_reaction(reaction.instance_id, ReactionKind::Poison)?;
        let outcome = self.apply_turn_poison(reaction, retired)?;
        self.pending_turn_reactions.remove(0);
        self.finish_turn_update_if_ready();
        Ok(outcome)
    }

    fn apply_turn_poison(
        &mut self,
        reaction: &mut PendingTurnReaction,
        retired: bool,
    ) -> Result<Option<PoisonOutcome>, Error> {
        if retired || self.is_retired(reaction.instance_id) {
            reaction.poison_damage = 0.0;
            return Ok(None);
        }
        let (side, target) = self
            .roster
            .allies
            .iter_mut()
            .map(|target| (Side::Ally, target))
            .chain(
                self.roster
                    .enemies
                    .iter_mut()
                    .map(|target| (Side::Enemy, target)),
            )
            .find(|(_, target)| target.instance_id == reaction.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let actor = &mut target.battle.actor;
        if actor.hp.current_hp == 0.0
            || !status_abnormality::contains(actor, StatusAbnormalityID::Poison)
        {
            reaction.poison_damage = 0.0;
            return Ok(None);
        }
        if !actor.hp.current_hp.is_finite()
            || !(0.0..=actor.hp.max_hp).contains(&actor.hp.current_hp)
        {
            return Err(Error::InvalidValue("Quest poison target HP"));
        }
        // Applied poison = min(current HP, poison damage recomputed from maximum HP).
        let strength = actor
            .status_abnormalities
            .iter()
            .find(|state| state.status_id == StatusAbnormalityID::Poison)
            .ok_or(Error::InvalidValue("Quest poison state"))?
            .poison_strength_permille;
        let damage = game_logic::damage::poison_with_strength(actor.hp.max_hp, strength)?
            .min(actor.hp.current_hp);
        let knocked_out = actor.hp.current_hp == damage;
        if knocked_out {
            if side == Side::Enemy {
                super::drop_runtime::evaluate_enemy(
                    &mut self.drops,
                    &self.plans,
                    self.wave_index,
                    target.instance_id,
                    &mut self.controls.random,
                )?;
            }
            super::wave_actions::clear_incapacitated_actions(
                &mut self.queues,
                &mut self.reserved_skills,
                &mut self.controls.panels,
                target.instance_id,
                &mut self.controls.random,
            )?;
            target.battle.timing.enabled = false;
        }
        actor.hp.current_hp -= damage;
        let hp = actor.hp.current_hp;
        if knocked_out {
            self.record_ally_ko(reaction.instance_id, side);
        }
        reaction.poison_damage = 0.0;
        Ok(Some(PoisonOutcome {
            instance_id: reaction.instance_id,
            side,
            damage,
            hp,
            knocked_out,
        }))
    }

    /// Starts a normal turn update, or forced elapsed turn if there is no acting instance.
    /// The caller resolves the returned reactions before committing the global turn.
    pub fn begin_turn_update(
        &mut self,
        acted: Option<u32>,
    ) -> Result<Vec<PendingTurnReaction>, Error> {
        self.update_turn(acted, false)
    }

    fn update_turn(
        &mut self,
        acted: Option<u32>,
        forced: bool,
    ) -> Result<Vec<PendingTurnReaction>, Error> {
        if !self.pending_turn_reactions.is_empty() {
            return Err(Error::InvalidValue("unresolved Quest turn reactions"));
        }
        self.current_turn
            .checked_add(1)
            .ok_or(Error::ArithmeticOverflow)?;
        let mut allies: Vec<_> = self.roster.allies.iter_mut().collect();
        let mut enemies: Vec<_> = self.roster.enemies.iter_mut().collect();
        allies.sort_by_key(|actor| actor.formation_slot);
        enemies.sort_by_key(|actor| actor.formation_slot);
        let mut roster: Vec<_> = allies.into_iter().chain(enemies).collect();
        let mut actors: Vec<_> = roster
            .iter()
            .map(|placed| placed.battle.actor.clone())
            .collect();
        let mut random = self.controls.random.clone();
        let rewait = if let Some(instance) = acted {
            let index = roster
                .iter()
                .position(|placed| placed.instance_id == instance)
                .ok_or(Error::InvalidFormation)?;
            if actors[index].hp.current_hp > 0.0 {
                let living = actors
                    .iter()
                    .filter(|actor| actor.hp.current_hp > 0.0)
                    .count();
                let mut timing = roster[index].battle.timing.clone();
                let wait = order::rewait(
                    timing.speed_current,
                    living,
                    actors[index].attack,
                    &mut random,
                )?;
                timing.set(wait)?;
                timing.enabled = true;
                Some((index, timing))
            } else {
                None
            }
        } else {
            None
        };
        let updates = status::update_turn(&mut actors, &mut random)?;
        let counts = updates
            .iter()
            .map(|update| {
                roster[update.actor]
                    .battle
                    .individual_turn_count
                    .checked_add(1)
                    .ok_or(Error::ArithmeticOverflow)
            })
            .collect::<Result<Vec<_>, _>>()?;
        if let Some((index, timing)) = rewait {
            roster[index].battle.timing = timing;
        }
        let mut released_statuses: Vec<Vec<_>> = roster
            .iter_mut()
            .zip(actors)
            .map(|(placed, actor)| {
                let released = placed
                    .battle
                    .actor
                    .status_abnormalities
                    .iter()
                    .filter(|before| !status_abnormality::contains(&actor, before.status_id))
                    .map(|before| before.status_id as u8)
                    .collect();
                placed.battle.actor = actor;
                released
            })
            .collect();
        let mut reactions = Vec::new();
        for (update, count) in updates.into_iter().zip(counts) {
            let placed = &mut roster[update.actor];
            let released = std::mem::take(&mut released_statuses[update.actor]);
            placed.battle.individual_turn_count = count;
            if !update.released {
                // Only completed regular updates without a natural release consume one turn.
                placed.battle.temporary_skills.retain_mut(|effect| {
                    effect.remaining_turns = effect.remaining_turns.saturating_sub(1);
                    effect.remaining_turns != 0
                });
                placed.battle.tick_special_skills();
            }
            if update.woke || update.poison_damage > 0.0 || !released.is_empty() {
                if update.woke {
                    self.pending_turn_reactions
                        .push((placed.instance_id, ReactionKind::Wake));
                }
                if update.poison_damage > 0.0 {
                    self.pending_turn_reactions
                        .push((placed.instance_id, ReactionKind::Poison));
                }
                reactions.push(PendingTurnReaction {
                    instance_id: placed.instance_id,
                    woke: update.woke,
                    poison_damage: update.poison_damage,
                    released_statuses: released,
                });
            }
        }
        self.controls.random = random;
        // Stable partition keeps ally/enemy management order within each phase.
        self.pending_turn_reactions
            .sort_by_key(|(_, kind)| *kind == ReactionKind::Wake);
        if forced {
            self.reset_turn_ability_flags();
        }
        self.finish_turn_update_if_ready();
        Ok(reactions)
    }
}
