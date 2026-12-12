use super::RestoredWave;
use crate::quest::{SettledWaveOutcome, runtime::queue::Queues, settled_wave_outcome};
use game_logic::Error;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaveEndDecision {
    Continue,
    Wait,
    BeginPreparation,
    BrokePoorBoxes(Vec<u32>),
    ResumeBattle,
    NextWave,
    QuestClear,
    Defeat,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WaveEndReadiness {
    pub turn_update_pending: bool,
    pub reactions_pending: bool,
    pub action_idle: bool,
    pub effects_idle: bool,
    pub living_units_idle: bool,
}

#[derive(Default)]
pub(super) struct State {
    preparing: bool,
    pub(super) outcome: Option<WaveEndDecision>,
    pub(super) resume_timing: Vec<u32>,
    pub(super) retirement_done: bool,
    broken_boxes: std::collections::BTreeSet<u32>,
    retired: std::collections::BTreeSet<u32>,
}

impl RestoredWave {
    pub(super) fn living_wave_sides(&self) -> Result<(bool, bool), Error> {
        let allies_alive = self
            .roster
            .allies
            .iter()
            .any(|ally| ally.battle.actor.hp.current_hp > 0.0);
        let mut enemies_alive = false;
        for enemy in &self.roster.enemies {
            let object = self
                .metadata
                .enemy(enemy.battle.actor.id)
                .ok_or(Error::InvalidValue("Quest Wave enemy metadata"))?;
            enemies_alive |= object.objecttype == 0 && enemy.battle.actor.hp.current_hp > 0.0;
        }
        Ok((allies_alive, enemies_alive))
    }

    pub fn retry_identity(&self) -> Result<serde_json::Value, &'static str> {
        if self.ending.outcome != Some(WaveEndDecision::Defeat) {
            return Err("Quest Wave is not defeated");
        }
        Ok(serde_json::json!({
            "quest_run_id": self.checkpoint_basis["quest_run_id"],
            "quest_id": self.quest_id,
            "wave_index": self.wave_index,
            "party": {
                "schema_version": crate::quest::party::SCHEMA_VERSION,
                "revision": self.checkpoint_basis["party_revision"],
                "formation_id": self.checkpoint_basis["party_snapshot"]["formation_id"],
                "members": self.checkpoint_basis["party_snapshot"]["members"],
            }
        }))
    }

    pub(super) fn accepts_action_registration(&self) -> bool {
        !self.awaiting_wave_checkpoint && !self.ending.preparing && self.ending.outcome.is_none()
    }

    pub fn evaluate_wave_end(
        &mut self,
        readiness: WaveEndReadiness,
    ) -> Result<WaveEndDecision, Error> {
        use WaveEndDecision::*;
        if self.awaiting_wave_checkpoint
            || self.ending.outcome.is_some()
            || readiness.turn_update_pending
            || readiness.reactions_pending
            || !self.pending_turn_reactions.is_empty()
        {
            return Ok(Wait);
        }
        let (ally_alive, normal_alive) = self.living_wave_sides()?;
        let mut boxes = Vec::new();
        for enemy in &self.roster.enemies {
            let object = self
                .metadata
                .enemy(enemy.battle.actor.id)
                .ok_or(Error::InvalidValue("Quest Wave enemy metadata"))?
                .objecttype;
            if enemy.battle.actor.hp.current_hp > 0.0 && object == 2 {
                boxes.push((enemy.formation_slot, enemy.instance_id));
            }
        }
        if normal_alive && ally_alive {
            if self.ending.preparing {
                if !(readiness.action_idle && readiness.effects_idle && readiness.living_units_idle)
                    || self.active_skill.is_some()
                    || self.active_normal.is_some()
                {
                    return Ok(Wait);
                }
                self.ending.preparing = false;
                for actor in self
                    .roster
                    .allies
                    .iter_mut()
                    .chain(&mut self.roster.enemies)
                {
                    if self.ending.resume_timing.contains(&actor.instance_id)
                        && super::wave_actions::can_act(&actor.battle.actor)
                    {
                        actor.battle.timing.enabled = true;
                    }
                }
                self.ending.resume_timing.clear();
                return Ok(ResumeBattle);
            }
            return Ok(Continue);
        }
        if !self.ending.preparing {
            self.cancel_unstarted_actions()?;
            self.ending.preparing = true;
            return Ok(BeginPreparation);
        }
        if !(readiness.action_idle && readiness.effects_idle && readiness.living_units_idle)
            || self.active_skill.is_some()
            || self.active_normal.is_some()
        {
            return Ok(Wait);
        }
        if !normal_alive && !boxes.is_empty() {
            boxes.sort_unstable();
            let mut broken = Vec::new();
            for (_, id) in boxes {
                if self.ending.broken_boxes.contains(&id) {
                    continue;
                }
                super::drop_runtime::evaluate_enemy(
                    &mut self.drops,
                    &self.plans,
                    self.wave_index,
                    id,
                    &mut self.controls.random,
                )?;
                let enemy = self
                    .roster
                    .enemies
                    .iter_mut()
                    .find(|enemy| enemy.instance_id == id)
                    .ok_or(Error::InvalidFormation)?;
                enemy.battle.actor.hp.current_hp = 0.0;
                enemy.battle.timing.enabled = false;
                self.ending.broken_boxes.insert(id);
                broken.push(id);
            }
            if !broken.is_empty() {
                return Ok(BrokePoorBoxes(broken));
            }
        }
        let outcome = match settled_wave_outcome(
            ally_alive,
            normal_alive,
            self.wave_index as usize == self.plans.len(),
        ) {
            SettledWaveOutcome::Continue => Continue,
            SettledWaveOutcome::NextWave => NextWave,
            SettledWaveOutcome::Clear => QuestClear,
            SettledWaveOutcome::Defeat => Defeat,
        };
        self.ending.outcome = Some(outcome.clone());
        Ok(outcome)
    }

    pub fn is_retired(&self, instance_id: u32) -> bool {
        self.ending.retired.contains(&instance_id)
    }

    pub fn retire_for_clear(&mut self, final_wave: bool) -> Result<Vec<u32>, Error> {
        let expected = if final_wave {
            WaveEndDecision::QuestClear
        } else {
            WaveEndDecision::NextWave
        };
        if self.ending.outcome.as_ref() != Some(&expected) {
            return Err(Error::InvalidValue("Quest Wave clear outcome mismatch"));
        }
        self.retire_remaining_objects()
    }

    /// Applies the non-reward retirement phase after the successful clear presentation finishes.
    pub fn retire_remaining_objects(&mut self) -> Result<Vec<u32>, Error> {
        if !matches!(
            self.ending.outcome,
            Some(WaveEndDecision::NextWave | WaveEndDecision::QuestClear)
        ) {
            return Err(Error::InvalidValue("Quest Wave has no clear outcome"));
        }
        let mut objects = Vec::new();
        for enemy in &mut self.roster.enemies {
            if enemy.battle.actor.hp.current_hp > 0.0 {
                let object = self
                    .metadata
                    .enemy(enemy.battle.actor.id)
                    .ok_or(Error::InvalidValue("Quest Wave enemy metadata"))?
                    .objecttype;
                if object != 0 {
                    objects.push(enemy);
                }
            }
        }
        objects.sort_by_key(|enemy| enemy.formation_slot);
        self.ending.retirement_done = true;
        Ok(objects
            .into_iter()
            .map(|enemy| {
                enemy.battle.actor.hp.current_hp = 0.0;
                enemy.battle.timing.enabled = false;
                self.ending.retired.insert(enemy.instance_id);
                enemy.instance_id
            })
            .collect())
    }

    fn cancel_unstarted_actions(&mut self) -> Result<(), Error> {
        let mut empty = Queues::new(*self.queues.panels());
        empty.restore_enemy_registration(self.queues.enemy_registration_remaining())?;
        self.ending
            .resume_timing
            .extend(self.queues.normal().iter().map(|&(id, _)| id));
        self.queues = empty;
        self.reserved_skills.clear();
        Ok(())
    }
}
