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
        let fingerprints = json!({
            "quest_id":quest_id,
            "formation_fingerprint_sha256":hash("formation_csv", None),
            "quest_definition_fingerprint_sha256":hash("quest_json", Some(quest_path)),
            "calculation_master_fingerprints":{
                "character":hash("character_csv", None), "skill":hash("skill_csv", None),
                "ability":hash("ability_csv", None),
                "offline_item":hash("offline_item_csv", None),
            },
            "display_metadata_fingerprints":{
                "character_quest_display":hash("character_quest_display_json", None).unwrap_or(""),
                "skill_quest_display":hash("skill_quest_display_json", None).unwrap_or("")
            }
        });
        let entries = crate::quest::checkpoint::input_entries(&fingerprints, &manifest)?;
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
        let entries = crate::quest::checkpoint::input_entries(&snapshot, &manifest)?;
        if let Err(diagnostic) =
            crate::quest::checkpoint::validate_saved_party(&snapshot, candidate)
        {
            if diagnostic.starts_with("blocked_spec:") {
                return Ok(json!({"blocked":super::blocked_skill_readiness(&diagnostic)}));
            }
            return Err(diagnostic);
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
        Ok(
            json!({"entries":entries,"wave_index":wave_index,"wave_digest":wave_digest,
            "quest_id":quest_id,"party":{
                "schema_version":crate::quest::party::SCHEMA_VERSION,
                "revision":snapshot["party_revision"],
                "formation_id":snapshot["party_snapshot"]["formation_id"],
                "members":snapshot["party_snapshot"]["members"],
            }}),
        )
    }
}
