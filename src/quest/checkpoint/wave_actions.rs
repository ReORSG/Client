use super::{AllySkillResult, AutoMode, PendingTurnReaction, RestoredWave};
use crate::quest::runtime::{
    PANEL_COUNT, Panel, gauge,
    queue::{Candidate, Queues, Side},
};
use game_logic::{
    Error,
    model::{CharacterBattle, StatusAbnormalityID},
    pseudorandom::Random,
    status_abnormality,
};
use std::collections::BTreeMap;

pub(super) fn clear_incapacitated_actions(
    queues: &mut Queues,
    reserved_skills: &mut BTreeMap<u32, SkillReservation>,
    panels: &mut [Panel; PANEL_COUNT],
    instance_id: u32,
    random: &mut Random,
) -> Result<(), Error> {
    queues.remove_incapacitated(instance_id, random)?;
    reserved_skills.remove(&instance_id);
    *panels = *queues.panels();
    Ok(())
}

#[derive(Clone, Debug, PartialEq)]
pub struct NormalAction {
    pub instance_id: u32,
    pub side: Side,
    pub panel: Panel,
    pub(super) next_attack_multiplier: f32,
    next_attack_sources: Vec<u32>,
}

pub(super) struct ActiveNormal {
    pub(super) instance_id: u32,
    pub(super) replaced_by_skill: bool,
    pub(super) hit_started: bool,
    pub(super) shake_pending: bool,
    pub(super) reactions: crate::quest::hit_options::NormalHitReactions,
    pub(super) cover: super::normal_cover::Cover,
    pub(super) cover_knocked_out: bool,
    pub(super) targets: Option<super::NormalTargets>,
    pub(super) next_target: usize,
    pub(super) modifiers: super::normal_modifiers::ActionModifiers,
    pub(super) counter_used: bool,
    pub(super) counter_knocked_out_attacker: bool,
    pub(super) counter_checked:
        std::collections::BTreeSet<(u32, super::normal_counter::CounterKind)>,
    pub(super) pursuit_checked: std::collections::BTreeSet<u32>,
    pub(super) pursuit_succeeded: std::collections::BTreeSet<u32>,
    pub(super) status_checked: std::collections::BTreeSet<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SkillReservation {
    pub instance_id: u32,
    pub skill_id: u32,
    pub uf: bool,
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ManualAction {
    Normal { instance_id: u32 },
    Skill { instance_id: u32 },
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum RegisteredAction {
    Normal(u32),
    Skill(SkillReservation),
}

pub enum ActionStep {
    AllySkill(AllySkillResult),
    Normal {
        action: NormalAction,
        enemy_skill: Option<AllySkillResult>,
    },
    ForcedTurn(Vec<PendingTurnReaction>),
}

pub(super) fn can_act(actor: &CharacterBattle) -> bool {
    actor.hp.current_hp > 0.0
        && !actor
            .status_abnormalities
            .iter()
            .any(|status| status.status_id == StatusAbnormalityID::Coma)
}

pub(super) fn select_castable_skill(
    instance_id: u32,
    actor: &CharacterBattle,
    gauge: u16,
    mut eligible: impl FnMut(u32) -> bool,
) -> Option<SkillReservation> {
    use crate::quest::runtime::queue::{SKILL_ONE_GAUGE, SKILL_TWO_GAUGE};
    if !can_act(actor) || status_abnormality::contains(actor, StatusAbnormalityID::Silence) {
        return None;
    }
    let main = actor.skill_state.skill_id;
    let uf = actor
        .uf_skill_state
        .as_ref()
        .map_or(0, |slot| slot.skill_id);
    let threshold = if main == 0 {
        SKILL_ONE_GAUGE
    } else {
        SKILL_TWO_GAUGE
    };
    let (skill_id, uf) = if uf != 0 && gauge >= threshold && eligible(uf) {
        (uf, true)
    } else if main != 0 && gauge >= SKILL_ONE_GAUGE && eligible(main) {
        (main, false)
    } else {
        return None;
    };
    Some(SkillReservation {
        instance_id,
        skill_id,
        uf,
    })
}

impl RestoredWave {
    pub fn begin_action_step(
        &mut self,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<Option<ActionStep>, Error> {
        if !self.controls.play_time_enabled
            || !self.accepts_action_registration()
            || self.active_normal.is_some()
            || self.active_skill.is_some()
            || !self.pending_turn_reactions.is_empty()
            || self.living_wave_sides()? != (true, true)
        {
            return Ok(None);
        }
        if let Some(skill) = self.execute_queued_ally_skill(sources)? {
            return Ok(Some(ActionStep::AllySkill(skill)));
        }
        if let Some(action) = self.take_normal_action()? {
            let enemy_skill = self.execute_enemy_action_skill(&action, sources)?;
            return Ok(Some(ActionStep::Normal {
                action,
                enemy_skill,
            }));
        }
        Ok(self.begin_forced_turn()?.map(ActionStep::ForcedTurn))
    }

    pub fn select_action(
        &mut self,
        manual: Option<ManualAction>,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<Option<RegisteredAction>, Error> {
        if !self.controls.play_time_enabled || !self.accepts_action_registration() {
            return Ok(None);
        }
        let normal = match manual {
            Some(ManualAction::Skill { instance_id }) => {
                if let Some(reservation) = self.reserve_castable_ally_skill(instance_id, sources)? {
                    return Ok(Some(RegisteredAction::Skill(reservation)));
                }
                None
            }
            Some(ManualAction::Normal { instance_id }) => Some(instance_id),
            None => None,
        };
        Ok(self
            .register_normal_action(normal)?
            .map(RegisteredAction::Normal))
    }

    pub fn reserve_ally_skill(
        &mut self,
        instance_id: u32,
        eligible: impl FnMut(&Self, u32, u32) -> bool,
    ) -> Result<Option<SkillReservation>, Error> {
        self.reserve_ally_skill_checked(instance_id, eligible, |_, _| Ok(()))
    }

    pub(super) fn reserve_ally_skill_checked(
        &mut self,
        instance_id: u32,
        mut eligible: impl FnMut(&Self, u32, u32) -> bool,
        validate: impl FnOnce(&CharacterBattle, u32) -> Result<(), Error>,
    ) -> Result<Option<SkillReservation>, Error> {
        if !self.accepts_action_registration() {
            return Ok(None);
        }
        let source = self
            .roster
            .allies
            .iter()
            .find(|placed| placed.instance_id == instance_id)
            .ok_or(Error::InvalidFormation)?;
        let actor = &source.battle.actor;
        let gauge = source.battle.skill_gauge;
        if self.reserved_skills.contains_key(&instance_id)
            || self
                .active_skill
                .is_some_and(|skill| skill.instance_id == instance_id)
        {
            return Ok(None);
        }
        let Some(reservation) = select_castable_skill(instance_id, actor, gauge, |skill| {
            eligible(self, instance_id, skill)
        }) else {
            return Ok(None);
        };
        validate(actor, reservation.skill_id)?;
        self.queues
            .request_skill(instance_id, true, true, false, gauge)?;
        self.reserved_skills.insert(instance_id, reservation);
        Ok(Some(reservation))
    }

    pub fn take_ally_skill(
        &mut self,
        mut eligible: impl FnMut(&Self, u32, u32) -> bool,
    ) -> Result<Option<SkillReservation>, Error> {
        use crate::quest::runtime::{gauge, queue::SKILL_ONE_GAUGE};
        if self.active_normal.is_some() || !self.pending_turn_reactions.is_empty() {
            return Ok(None);
        }
        if self.active_skill.is_some() {
            return Err(Error::InvalidValue("active Quest Skill"));
        }
        while let Some(instance_id) = self.queues.next_skill() {
            let reservation =
                *self
                    .reserved_skills
                    .get(&instance_id)
                    .ok_or(Error::InvalidValue(
                        "Quest reservation missing frozen Skill",
                    ))?;
            let index = self
                .roster
                .allies
                .iter()
                .position(|placed| placed.instance_id == instance_id)
                .ok_or(Error::InvalidFormation)?;
            let source = &self.roster.allies[index].battle;
            let actor = &source.actor;
            let slot = if reservation.uf {
                actor.uf_skill_state.as_ref()
            } else {
                Some(&actor.skill_state)
            };
            let count = slot
                .filter(|slot| slot.skill_id == reservation.skill_id)
                .filter(|_| {
                    source.skill_gauge >= SKILL_ONE_GAUGE
                        && can_act(actor)
                        && !status_abnormality::contains(actor, StatusAbnormalityID::Silence)
                        && eligible(self, instance_id, reservation.skill_id)
                })
                .map(|slot| {
                    slot.activation_count
                        .checked_add(1)
                        .ok_or(Error::ArithmeticOverflow)
                })
                .transpose()?;
            let started = self.queues.start_skill(count.is_some())?;
            self.reserved_skills.remove(&instance_id);
            if let (Some(_), Some(count)) = (started, count) {
                let source = &mut self.roster.allies[index].battle;
                if reservation.uf {
                    let slot = source
                        .actor
                        .uf_skill_state
                        .as_mut()
                        .ok_or(Error::InvalidValue("Quest UF slot"))?;
                    slot.activation_count = count;
                } else {
                    source.actor.skill_state.activation_count = count;
                }
                source.skill_gauge = gauge::consume(source.skill_gauge, reservation.uf);
                self.active_skill = Some(reservation);
                return Ok(Some(reservation));
            }
        }
        Ok(None)
    }

    /// Runs normal action selection after the caller has tried manual Skill registration.
    pub fn register_normal_action(&mut self, manual: Option<u32>) -> Result<Option<u32>, Error> {
        if !self.controls.play_time_enabled || !self.accepts_action_registration() {
            return Ok(None);
        }
        let mut candidates = Vec::new();
        for (side, roster) in [
            (Side::Ally, &self.roster.allies),
            (Side::Enemy, &self.roster.enemies),
        ] {
            let start = candidates.len();
            candidates.extend(roster.iter().map(|placed| {
                let battle = &placed.battle;
                let actor = &battle.actor;
                Candidate {
                    instance_id: placed.instance_id,
                    side,
                    slot: placed.formation_slot,
                    ready: battle.timing.enabled && battle.timing.remaining == 0.0,
                    actable: can_act(actor),
                    manually_requested: side == Side::Ally && manual == Some(placed.instance_id),
                    speed_current: battle.timing.speed_current,
                    base_attack: actor.attack,
                }
            }));
            candidates[start..].sort_by_key(|candidate| candidate.slot);
        }
        let selected = self.queues.enqueue_ready(
            &candidates,
            matches!(self.controls.auto_mode, AutoMode::Auto),
            &mut self.controls.random,
        )?;
        if let Some(instance_id) = selected {
            let actor = self
                .roster
                .allies
                .iter_mut()
                .chain(&mut self.roster.enemies)
                .find(|actor| actor.instance_id == instance_id)
                .ok_or(Error::InvalidFormation)?;
            actor.battle.timing.enabled = false;
        }
        self.sync_registration_timer()?;
        Ok(selected)
    }

    /// Takes the next normal action after the current action and any Skill reservations finish.
    pub fn take_normal_action(&mut self) -> Result<Option<NormalAction>, Error> {
        if !self.controls.play_time_enabled
            || self.active_normal.is_some()
            || !self.pending_turn_reactions.is_empty()
            || self.active_skill.is_some()
            || self.queues.next_skill().is_some()
        {
            return Ok(None);
        }
        while let Some(&(instance_id, side)) = self.queues.normal().front() {
            let actor = self
                .roster
                .find(side, instance_id)
                .ok_or(Error::InvalidFormation)?;
            if !can_act(&actor.battle.actor) {
                self.queues
                    .remove_incapacitated(instance_id, &mut self.controls.random)?;
                self.controls.panels = *self.queues.panels();
                continue;
            }
            let mut effects: Vec<_> = actor.battle.next_normal_attack.iter().collect();
            effects.sort_by_key(|effect| effect.source_skill_id);
            // M_next = 1 + sum(m_i - 1), accumulating in ascending SkillID order.
            let bonus = effects.iter().fold(0.0, |sum, effect| {
                sum + (effect.damage_multiplier.value() - 1.0)
            });
            let next_attack_sources = effects
                .iter()
                .map(|effect| effect.source_skill_id)
                .collect();
            let action =
                self.queues
                    .pop_normal(&mut self.controls.random)?
                    .map(|(instance_id, panel)| NormalAction {
                        instance_id,
                        side,
                        panel,
                        next_attack_multiplier: 1.0
                            + (bonus + ((1.0 + actor.battle.special_values.attack_bonus) - 1.0)),
                        next_attack_sources,
                    });
            self.controls.panels = *self.queues.panels();
            if action
                .as_ref()
                .is_some_and(|action| action.panel == Panel::SkillGaugeUp)
            {
                let actor = self
                    .roster
                    .find_mut(side, instance_id)
                    .ok_or(Error::InvalidFormation)?;
                let battle = &mut actor.battle;
                const PANEL_GAUGE_GAIN: u16 = 50;
                battle.skill_gauge = gauge::add(
                    battle.skill_gauge,
                    PANEL_GAUGE_GAIN,
                    super::normal_hit::gauge_limit(&battle.actor),
                );
            }
            self.active_normal = action.as_ref().map(|action| ActiveNormal {
                instance_id: action.instance_id,
                replaced_by_skill: false,
                hit_started: false,
                shake_pending: action.panel.tray_type() > 4,
                reactions: Default::default(),
                cover: Default::default(),
                cover_knocked_out: false,
                targets: None,
                next_target: 0,
                modifiers: Default::default(),
                counter_used: false,
                counter_knocked_out_attacker: false,
                counter_checked: Default::default(),
                pursuit_checked: Default::default(),
                pursuit_succeeded: Default::default(),
                status_checked: Default::default(),
            });
            if action.is_some() {
                self.reset_turn_ability_flags();
                self.action_heals.clear();
            }
            if action
                .as_ref()
                .is_some_and(|action| action.side == Side::Enemy)
            {
                self.combo.enemy_action_started();
            }
            return Ok(action);
        }
        Ok(None)
    }

    /// Closes the attack and starts the regular turn update.
    pub fn complete_normal_action(
        &mut self,
        action: NormalAction,
    ) -> Result<Vec<PendingTurnReaction>, Error> {
        self.complete_normal_action_with_cover(action)
            .map(|(reactions, _)| reactions)
    }

    pub(crate) fn complete_normal_action_with_cover(
        &mut self,
        action: NormalAction,
    ) -> Result<(Vec<PendingTurnReaction>, Option<u32>), Error> {
        let active = self
            .active_normal
            .as_ref()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if active
            .targets
            .as_ref()
            .is_some_and(|targets| active.next_target < targets.targets.len())
        {
            return Err(Error::InvalidValue("unresolved Quest normal targets"));
        }
        let replaced_by_skill = active.replaced_by_skill;
        let cover_knockout = self.finalize_cover_knockout(action.side)?;
        let (ally_alive, enemy_alive) = self.living_wave_sides()?;
        let reactions = if ally_alive && enemy_alive {
            self.begin_turn_update(Some(action.instance_id))?
        } else {
            Vec::new()
        };
        let actor = self
            .roster
            .find_mut(action.side, action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        if action.side == Side::Ally && !enemy_alive && can_act(&actor.battle.actor) {
            // The cleared Wave skips rewait, but the completed action must release its timing stop at the boundary.
            self.ending.resume_timing.push(action.instance_id);
        }
        if !replaced_by_skill {
            actor
                .battle
                .next_normal_attack
                .retain(|effect| !action.next_attack_sources.contains(&effect.source_skill_id));
        }
        self.active_normal = None;
        Ok((reactions, cover_knockout))
    }
}
