use super::GameAssetsCore;
use crate::quest::checkpoint::{ActionStep, NormalAction, PendingTurnReaction, RestoredWave};
use crate::quest::runtime::queue::Side;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct QuestWaveCore {
    wave: RestoredWave,
    normal_action: Option<NormalAction>,
    reactions: Vec<PendingTurnReaction>,
    clock: crate::presentation::clock::ForegroundClock,
}

impl QuestWaveCore {
    fn record_normal_action(&mut self, action: NormalAction) -> serde_json::Value {
        let summary = serde_json::json!({
            "instance_id": action.instance_id,
            "ally": action.side == Side::Ally,
            "panel": action.panel.tray_type()
        });
        self.normal_action = Some(action);
        summary
    }

    fn turn_reaction_view(&self) -> serde_json::Value {
        serde_json::Value::Array(
            self.reactions
                .iter()
                .map(|reaction| {
                    serde_json::json!({
                        "instance_id": reaction.instance_id,
                        "wake": reaction.woke,
                        "poison": reaction.poison_damage > 0.0,
                        "released_statuses": reaction.released_statuses
                    })
                })
                .collect(),
        )
    }

    fn new(wave: RestoredWave) -> Self {
        Self {
            wave,
            normal_action: None,
            reactions: Vec::new(),
            clock: Default::default(),
        }
    }
}

#[wasm_bindgen]
impl QuestWaveCore {
    pub fn set_clock_foreground(&mut self, foreground: bool) {
        self.clock.set_foreground(foreground);
    }

    pub fn tick_clock(&mut self, now: f64) -> Result<(), JsValue> {
        let elapsed = self.clock.sample(now).map_err(JsValue::from_str)?;
        if elapsed > 0.0 {
            self.advance_wait(elapsed as f32)?;
        }
        Ok(())
    }

    pub fn change_battle_speed_at(&mut self, now: f64, speed: u8) -> Result<(), JsValue> {
        if !matches!(speed, 1 | 2 | 4) {
            return Err(JsValue::from_str("Quest battle speed is invalid"));
        }
        self.tick_clock(now)?;
        self.set_battle_speed(speed)
    }

    pub fn cycle_battle_speed_at(&mut self, now: f64) -> Result<(), JsValue> {
        let speed = match self.wave.controls.speed_multiplier {
            1 => 2,
            2 => 4,
            _ => 1,
        };
        self.change_battle_speed_at(now, speed)
    }

    pub fn battle_view(&self) -> String {
        self.wave.battle_view().to_string()
    }
    pub fn presentation_roster(&self) -> String {
        self.wave.presentation_roster().to_string()
    }
    pub fn display_resource_ids(&self) -> String {
        self.wave.display_resource_ids().to_string()
    }

    pub fn take_turn_heals(&mut self) -> String {
        self.wave.take_turn_heals().to_string()
    }

    pub fn take_action_heal_display(&mut self) -> String {
        self.wave.take_action_heal_display().to_string()
    }

    pub fn advance_wait(&mut self, foreground_seconds: f32) -> Result<(), JsValue> {
        self.wave
            .advance_wait(foreground_seconds)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn set_battle_speed(&mut self, speed: u8) -> Result<(), JsValue> {
        self.wave
            .set_battle_speed(speed)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn set_battle_auto(&mut self, enabled: bool) -> Result<(), JsValue> {
        self.wave
            .set_battle_auto(enabled)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn toggle_battle_auto(&mut self) -> Result<(), JsValue> {
        self.set_battle_auto(matches!(
            self.wave.controls.auto_mode,
            crate::quest::checkpoint::AutoMode::Manual
        ))
    }

    pub fn register_normal_action(&mut self, manual: Option<u32>) -> Result<Option<u32>, JsValue> {
        self.wave
            .register_normal_action(manual)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn take_normal_action(&mut self) -> String {
        crate::platform::response(
            self.wave
                .take_normal_action()
                .map(|action| {
                    let Some(action) = action else {
                        return serde_json::Value::Null;
                    };
                    self.record_normal_action(action)
                })
                .map_err(|error| error.to_string()),
        )
    }

    pub fn complete_normal_action(&mut self) -> String {
        crate::platform::response((|| {
            let action = self
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            let (reactions, cover_knockout) = self
                .wave
                .complete_normal_action_with_cover(action.clone())
                .map_err(|error| error.to_string())?;
            self.reactions = reactions;
            self.normal_action = None;
            Ok(serde_json::json!({
                "reactions": self.turn_reaction_view(),
                "cover_knockout": cover_knockout
            }))
        })())
    }

    pub fn begin_forced_turn(&mut self) -> String {
        crate::platform::response((|| {
            let Some(reactions) = self
                .wave
                .begin_forced_turn()
                .map_err(|error| error.to_string())?
            else {
                return Ok(serde_json::Value::Null);
            };
            self.reactions = reactions;
            Ok(self.turn_reaction_view())
        })())
    }

    pub fn resolve_turn_wake(&mut self, instance_id: u32) -> Result<bool, JsValue> {
        let Some(reaction) = self.reactions.iter_mut().find(|reaction| reaction.woke) else {
            return Ok(false);
        };
        if reaction.instance_id != instance_id {
            return Err(JsValue::from_str("Quest wake reaction is out of order"));
        }
        self.wave
            .resolve_turn_wake(reaction)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn resolve_turn_poison(&mut self, instance_id: u32) -> String {
        crate::platform::response((|| {
            let Some(reaction) = self
                .reactions
                .iter_mut()
                .find(|reaction| reaction.poison_damage > 0.0)
            else {
                return Ok(serde_json::Value::Null);
            };
            if reaction.instance_id != instance_id {
                return Err("Quest poison reaction is out of order".into());
            }
            let outcome = self
                .wave
                .resolve_turn_poison(reaction, false)
                .map_err(|error| error.to_string())?;
            Ok(outcome.map_or(serde_json::Value::Null, |outcome| outcome.battle_record()))
        })())
    }

    pub fn wave_index(&self) -> u32 {
        self.wave.wave_index
    }
    pub fn quest_run_id(&self) -> String {
        crate::platform::response(self.wave.quest_run_id().map(serde_json::Value::from))
    }

    pub fn quest_id(&self) -> u32 {
        self.wave.quest_id()
    }
    pub fn awaiting_checkpoint(&self) -> bool {
        self.wave.awaiting_checkpoint()
    }
    pub fn matches_committed_checkpoint(&self, checkpoint: &str) -> String {
        crate::platform::response(
            self.wave
                .matches_committed_checkpoint(checkpoint)
                .map(|()| serde_json::Value::Null),
        )
    }
    pub fn retry_identity(&self) -> String {
        crate::serialization::value::response(self.wave.retry_identity())
    }
    pub fn evaluate_wave_end(&mut self, readiness: &str, now: Option<f64>) -> String {
        crate::platform::response((|| {
            let readiness = crate::serialization::json::parse(readiness)?;
            if let Some(now) = now {
                // Sample before the state change, so stopped time is excluded on same-Wave return.
                let elapsed = self.clock.sample(now)?;
                if elapsed > 0.0 {
                    self.wave
                        .advance_wait(elapsed as f32)
                        .map_err(|error| error.to_string())?;
                }
            }
            let decision = self
                .wave
                .evaluate_wave_end(readiness)
                .map_err(|error| error.to_string())?;
            serde_json::to_value(decision).map_err(|error| error.to_string())
        })())
    }

    pub fn retire_remaining_objects(&mut self, final_wave: bool) -> String {
        crate::platform::response(
            self.wave
                .retire_for_clear(final_wave)
                .map(|objects| serde_json::json!(objects))
                .map_err(|error| error.to_string()),
        )
    }

    pub fn encode_checkpoint(&self, wave_digest: &str) -> Result<String, JsValue> {
        self.wave
            .encode_next_checkpoint(wave_digest)
            .map_err(|error| JsValue::from_str(&error))
    }

    pub fn confirm_checkpoint(
        &mut self,
        wave_digest: &str,
        committed: &str,
    ) -> Result<(), JsValue> {
        self.wave
            .confirm_next_checkpoint(wave_digest, committed)
            .map_err(|error| JsValue::from_str(&error))
    }
}

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn quest_route_progress(&self, economy: &str, weekday: u8) -> String {
        let result = crate::serialization::json::parse_value(economy)
            .and_then(|state| self.0.quest_route_progress(&state, weekday));
        crate::platform::response(result)
    }

    pub fn story_quest_start_unlocked(&self, economy: &str, quest_id: u32) -> String {
        let result = crate::serialization::json::parse_value(economy)
            .and_then(|state| self.0.story_quest_start_unlocked(&state, quest_id))
            .map(|unlocked| serde_json::json!(unlocked));
        crate::platform::response(result)
    }

    pub fn check_story_quest_admission(&self, economy: &str, quest_id: u32) -> String {
        let result = (|| {
            if !crate::quest::categories::StoryPart::has_quest_id_format(quest_id) {
                return Ok(());
            }
            let economy = crate::serialization::json::parse_value(economy)?;
            match self.0.story_quest_start_unlocked(&economy, quest_id)? {
                Some(true) => Ok(()),
                Some(false) => Err("QUEST_STORY_PREDECESSOR_UNCLEARED".to_owned()),
                None => Err("QUEST_STORY_UNLOCK_UNVERIFIED".to_owned()),
            }
        })();
        crate::platform::response(result.map(|()| serde_json::Value::Null))
    }

    pub fn story_quest_viewing_unlocked(&self, economy: &str, quest_id: u32) -> String {
        let result = crate::serialization::json::parse_value(economy)
            .and_then(|state| self.0.story_quest_viewing_unlocked(&state, quest_id))
            .map(|unlocked| serde_json::json!(unlocked));
        crate::platform::response(result)
    }
    pub fn unlocked_story_episodes(&self, economy: &str) -> String {
        crate::platform::response(
            crate::serialization::json::parse_value(economy)
                .and_then(|state| self.0.unlocked_story_episodes(&state)),
        )
    }
    pub fn initial_quest_inputs(&self, quest_id: u32, manifest: &str) -> String {
        crate::platform::response(self.0.initial_quest_inputs(quest_id, manifest))
    }

    pub fn prepare_initial_quest_wave(
        &self,
        input: &str,
        quest: &str,
    ) -> Result<QuestWaveCore, JsValue> {
        self.0
            .prepare_initial_quest_wave(input, quest)
            .map(QuestWaveCore::new)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn prepare_next_quest_wave(&self, wave: &mut QuestWaveCore) -> Result<(), JsValue> {
        self.0
            .prepare_next_quest_wave(&mut wave.wave)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn prepare_quest_normal_targets(
        &self,
        wave: &mut QuestWaveCore,
        origin: Option<u8>,
    ) -> String {
        crate::platform::response((|| {
            let action = wave
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            self.0
                .prepare_quest_normal_targets(&mut wave.wave, action, origin)
        })())
    }

    pub fn apply_quest_normal_hit(&self, wave: &mut QuestWaveCore, index: &JsValue) -> String {
        crate::platform::response((|| {
            let index = index
                .as_f64()
                .filter(|value| value.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(value))
                .ok_or("通常攻撃のヒット番号が不正です。")? as u32;
            let action = wave
                .normal_action
                .as_ref()
                .ok_or("No active Quest normal action")?;
            self.0
                .apply_quest_normal_hit(&mut wave.wave, action, index as usize)
        })())
    }
    pub fn reserve_quest_ally_skill(&self, wave: &mut QuestWaveCore, instance: u32) -> String {
        crate::platform::response(self.0.reserve_quest_ally_skill(&mut wave.wave, instance))
    }
    pub fn select_quest_action(&self, wave: &mut QuestWaveCore, manual: &str) -> String {
        crate::platform::response(
            crate::serialization::json::parse(manual)
                .and_then(|manual| self.0.select_quest_action(&mut wave.wave, manual)),
        )
    }
    pub fn quest_battle_view(&self, wave: &QuestWaveCore) -> String {
        crate::platform::response(self.0.quest_battle_view(&wave.wave))
    }
    pub fn quest_normal_effects(&self, wave: &QuestWaveCore) -> String {
        crate::platform::response(self.0.quest_normal_effects(&wave.wave))
    }
    pub fn quest_admission_resources(&self, quest_id: u32, party: &str) -> String {
        crate::platform::response(self.0.quest_admission_resources(quest_id, party))
    }
    pub fn validate_quest_admission_party(&self, quest_id: u32, party: &str) -> String {
        crate::platform::response(
            self.0
                .validate_quest_admission_party(quest_id, party)
                .map(|()| serde_json::Value::Null),
        )
    }
    pub fn quest_voice_references(&self, wave: &QuestWaveCore) -> String {
        crate::platform::response(self.0.quest_voice_references(&wave.wave))
    }
    pub fn quest_battle_hud(&self, wave: &QuestWaveCore) -> Result<String, JsValue> {
        self.0
            .quest_battle_hud(&wave.wave)
            .map_err(|error| JsValue::from_str(&error))
    }
    pub fn execute_quest_ally_skill(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response(self.0.execute_quest_ally_skill(&mut wave.wave))
    }
    pub fn take_quest_action(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response((|| {
            let Some(action) = wave
                .wave
                .take_normal_action()
                .map_err(|error| error.to_string())?
            else {
                return Ok(serde_json::Value::Null);
            };
            let skill = self.0.execute_quest_enemy_skill(&mut wave.wave, &action)?;
            let mut summary = wave.record_normal_action(action);
            summary["skill"] = serde_json::json!(skill);
            Ok(summary)
        })())
    }
    pub fn begin_quest_step(&self, wave: &mut QuestWaveCore) -> String {
        crate::platform::response(self.0.begin_quest_step(&mut wave.wave).map(|step| match step {
            Some(ActionStep::AllySkill(skill)) => serde_json::json!({"kind":"ally_skill","skill":skill}),
            Some(ActionStep::Normal { action, enemy_skill }) => {
                let mut result = wave.record_normal_action(action);
                result["kind"] = serde_json::json!("normal");
                result["enemy_skill"] = serde_json::json!(enemy_skill);
                result
            }
            Some(ActionStep::ForcedTurn(reactions)) => {
                wave.reactions = reactions;
                serde_json::json!({"kind":"forced_turn","reactions":wave.turn_reaction_view()})
            }
            None => serde_json::Value::Null,
        }))
    }
    pub fn final_quest_rewards(&self, wave: &QuestWaveCore, cleared: bool) -> String {
        crate::platform::response(self.0.final_quest_rewards(&wave.wave, cleared))
    }
    pub fn quest_checkpoint_inputs(&self, checkpoint: &str, manifest: &str) -> String {
        crate::platform::response(self.0.quest_checkpoint_inputs(checkpoint, manifest))
    }
    pub fn quest_snapshot_follower_rank_ids(&self, party: &str) -> String {
        crate::platform::response(
            crate::serialization::json::parse::<crate::quest::party::Snapshot>(party)
                .map(|snapshot| serde_json::json!(snapshot.follower_rank_ids())),
        )
    }
    pub fn validate_quest_snapshot_follower_ranks(&self, party: &str, ranks: &str) -> String {
        let result = (|| {
            let snapshot: crate::quest::party::Snapshot = crate::serialization::json::parse(party)?;
            let ranks = crate::serialization::json::parse(ranks)?;
            snapshot.validate_follower_ranks(&ranks)?;
            Ok::<_, String>(serde_json::Value::Null)
        })();
        crate::platform::response(result)
    }
    pub fn verify_quest_resume(&self, checkpoint: &str, quest: &str) -> String {
        match self.0.verify_quest_resume(checkpoint, quest) {
            Ok(status) => status.to_string(),
            Err(error) => crate::platform::response(Err(error)),
        }
    }
    pub fn restore_quest_wave(
        &self,
        checkpoint: &str,
        quest: &str,
    ) -> Result<QuestWaveCore, JsValue> {
        self.0
            .restore_quest_wave(checkpoint, quest)
            .map(QuestWaveCore::new)
            .map_err(|error| JsValue::from_str(&error))
    }
}
