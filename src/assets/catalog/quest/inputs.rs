use super::Catalog;
use crate::assets::game_assets;
use serde::Deserialize;
use serde_json::{Value, json};

impl Catalog {
    pub fn initial_quest_inputs(&self, quest_id: u32, manifest: &str) -> Result<Value, String> {
        let candidate = self.verified_quest_sources()?;
        if self.quest_ready(&json!(quest_id))["ok"] != true {
            return Err("Quest data has unresolved references".into());
        }
        let manifest = game_assets::manifest(manifest)?;
        let hash = |kind: &str, path: Option<&str>| {
            manifest
                .files
                .iter()
                .find(|entry| entry.kind == kind && path.is_none_or(|path| entry.path == path))
                .map(|entry| entry.sha256.as_str())
        };
        let quest_path = candidate
            .quest_paths
            .get(&quest_id)
            .ok_or("Unknown QuestID")?;
        let metadata_path = format!("./assets/data/quest_metadata/{quest_id}.json");
        let reward = candidate
            .quest_reward_sources
            .get(&quest_id.to_string())
            .ok_or("Quest reward source is unavailable")?;
        let fingerprints = json!({
            "quest_id":quest_id,
            "formation_fingerprint_sha256":hash("formation_csv", None),
            "quest_definition_fingerprint_sha256":hash("quest_json", Some(quest_path)),
            "calculation_master_fingerprints":{
                "character":hash("character_csv", None), "skill":hash("skill_csv", None),
                "ability":hash("ability_csv", None), "quest_rewards":reward.sha256,
                "offline_item":hash("offline_item_csv", None),
                "quest_metadata":hash("quest_metadata_json", Some(&metadata_path))
            },
            "display_metadata_fingerprints":{
                "character_quest_display":hash("character_quest_display_json", None),
                "skill_quest_display":hash("skill_quest_display_json", None)
            }
        });
        let entries = crate::quest::checkpoint::input_entries(
            &fingerprints,
            &manifest,
            &candidate.quest_reward_sources,
        )?;
        Ok(json!({"entries":entries,"fingerprints":fingerprints}))
    }

    pub fn quest_checkpoint_inputs(
        &self,
        checkpoint: &str,
        manifest: &str,
    ) -> Result<Value, String> {
        let candidate = self.verified_quest_sources()?;
        let manifest = game_assets::manifest(manifest)?;
        let snapshot: Value = crate::serialization::json::parse(checkpoint)?;
        let quest_id =
            u32::deserialize(&snapshot["quest_id"]).map_err(|_| "Invalid saved QuestID")?;
        let readiness = self.quest_ready(&json!(quest_id));
        if readiness["ok"] != true {
            return Ok(json!({"blocked":readiness}));
        }
        if !candidate.quest_metadata.contains_key(&quest_id) {
            return Err("Verified Quest metadata is unavailable".into());
        }
        let entries = crate::quest::checkpoint::input_entries(
            &snapshot,
            &manifest,
            &candidate.quest_reward_sources,
        )?;
        crate::quest::checkpoint::validate_saved_party(&snapshot, candidate)?;
        let party = crate::quest::party::Snapshot::deserialize(&snapshot["party_snapshot"])
            .map_err(|error| error.to_string())?;
        if let Err(diagnostic) = candidate.validate_party_skill_logic(&party) {
            if diagnostic.starts_with("blocked_spec:") {
                return Ok(json!({"blocked":super::blocked_skill_readiness(&diagnostic)}));
            }
            return Ok(
                json!({"blocked":{"ok":false,"kind":"invalid_published_data",
                "code":"QUEST_PUBLISHED_DATA_INVALID","diagnostic":diagnostic,
                "error":"編成で使用するSkillの計算用データが不足しています。"}}),
            );
        }
        crate::quest::checkpoint::validate_saved_stats(&snapshot, candidate)?;
        let wave_index = snapshot["resume_wave_index"]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .filter(|&value| value > 0)
            .ok_or("invalid checkpoint Wave index")?;
        let wave_digest = snapshot["wave_definition_fingerprint_sha256"]
            .as_str()
            .ok_or("missing checkpoint Wave fingerprint")?;
        Ok(json!({"entries":entries,"wave_index":wave_index,"wave_digest":wave_digest}))
    }
}
