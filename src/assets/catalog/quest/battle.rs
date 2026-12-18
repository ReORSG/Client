use super::Catalog;
use serde::Deserialize;
use serde_json::{Value, json};

impl Catalog {
    pub fn validate_quest_admission_party(&self, quest_id: u32, party: &str) -> Result<(), String> {
        let snapshot: crate::quest::party::Snapshot = crate::serialization::json::parse(party)?;
        let sources = self.verified_quest_sources()?;
        snapshot.validate(sources)?;
        snapshot.validate_quest_attribute(quest_id, sources)
    }

    pub fn prepare_initial_quest_wave(
        &self,
        input: &str,
        quest: &str,
    ) -> Result<crate::quest::checkpoint::RestoredWave, String> {
        use crate::quest::{
            checkpoint::{self, AutoMode, InitialWaveInput},
            data::U64Decimal,
            party::Snapshot,
        };
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Start {
            quest_id: u32,
            run_id: u64,
            epoch_microseconds: U64Decimal,
            auto_mode: AutoMode,
            speed: u8,
            party_snapshot: Snapshot,
            party_revision: u64,
            fingerprints: Value,
        }

        let sources = self.verified_quest_sources()?;
        let start: Start = crate::serialization::json::parse(input)?;
        if self.quest_ready(&json!(start.quest_id))["ok"] != true {
            return Err("Quest data has unresolved references".into());
        }
        checkpoint::prepare_initial_wave(
            InitialWaveInput {
                quest_id: start.quest_id,
                run_id: start.run_id,
                seed: crate::quest::runtime::initial_seed(start.epoch_microseconds.0),
                auto_mode: start.auto_mode,
                speed: start.speed,
                party: &start.party_snapshot,
                party_revision: start.party_revision,
                quest,
                fingerprints: start.fingerprints,
            },
            sources,
            |_, _| Ok(()),
        )
    }

    pub fn verify_quest_resume(&self, checkpoint: &str, quest: &str) -> Result<Value, String> {
        let restored = self.restore_quest_wave(checkpoint, quest)?;
        Ok(json!({"ok": true, "value": {"wave_index": restored.wave_index}}))
    }

    pub fn restore_quest_wave(
        &self,
        checkpoint: &str,
        quest: &str,
    ) -> Result<crate::quest::checkpoint::RestoredWave, String> {
        use crate::quest::{checkpoint, runtime};
        let sources = self.verified_quest_sources()?;
        let snapshot = crate::serialization::json::parse(checkpoint)?;
        checkpoint::restore_wave_from_snapshot(
            std::borrow::Cow::Owned(snapshot),
            quest,
            sources,
            u64::from(runtime::ALLY_PLAYER_ID),
            u64::from(runtime::ENEMY_PLAYER_ID),
        )
    }

    pub fn prepare_next_quest_wave(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<(), String> {
        let sources = self.verified_quest_sources()?;
        wave.prepare_next_wave(sources)
            .map_err(|error| error.to_string())
    }

    pub fn prepare_quest_normal_targets(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
        origin: Option<u8>,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let origin = origin
            .map(game_logic::formation::Position::new)
            .transpose()
            .map_err(|error| error.to_string())?;
        let targets = wave
            .prepare_normal_targets(action, origin, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(targets).map_err(|error| error.to_string())
    }

    pub fn final_quest_rewards(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
        cleared: bool,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        wave.final_rewards(sources, cleared)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn apply_quest_normal_hit(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
        index: usize,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let hit = wave
            .apply_prepared_normal_hit(action, index, Default::default(), sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(hit).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn begin_quest_step(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<Option<crate::quest::checkpoint::ActionStep>, String> {
        let sources = self.verified_quest_sources()?;
        wave.begin_action_step(sources)
            .map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn quest_battle_hud(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<String, String> {
        let sources = self.verified_quest_sources()?;
        Ok(wave.battle_hud(sources).to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn quest_battle_view(
        &self,
        wave: &crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        Ok(wave.battle_view_with_sources(Some(sources)))
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn select_quest_action(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        manual: Option<crate::quest::checkpoint::ManualAction>,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let selected = wave
            .select_action(manual, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(selected).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn reserve_quest_ally_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        instance: u32,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let reservation = wave
            .reserve_castable_ally_skill(instance, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(reservation).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn execute_quest_ally_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let cast = wave
            .execute_queued_ally_skill(sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(cast).map_err(|error| error.to_string())
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn execute_quest_enemy_skill(
        &self,
        wave: &mut crate::quest::checkpoint::RestoredWave,
        action: &crate::quest::checkpoint::NormalAction,
    ) -> Result<Value, String> {
        let sources = self.verified_quest_sources()?;
        let cast = wave
            .execute_enemy_action_skill(action, sources)
            .map_err(|error| error.to_string())?;
        serde_json::to_value(cast).map_err(|error| error.to_string())
    }
}
