use crate::assets::game_assets::{Entry, Manifest};
use crate::serialization::valid_sha256;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::BTreeMap;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CalculationFingerprints {
    pub character: String,
    pub skill: String,
    pub ability: String,
    pub offline_item: String,
}

impl CalculationFingerprints {
    pub(super) fn valid(&self) -> bool {
        [
            &self.character,
            &self.skill,
            &self.ability,
            &self.offline_item,
        ]
        .into_iter()
        .all(|hash| valid_sha256(hash))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DisplayFingerprints {
    pub character_quest_display: String,
    pub skill_quest_display: String,
}

impl DisplayFingerprints {
    pub(super) fn valid(&self) -> bool {
        [
            self.character_quest_display.as_str(),
            self.skill_quest_display.as_str(),
        ]
        .into_iter()
        .all(|hash| hash.is_empty() || valid_sha256(hash))
    }
}

/// Extracts the exact UTF-8 object bytes, including internal JSON whitespace.
pub fn raw_wave_bytes(quest_json: &str, wave_index: u32) -> Result<&[u8], String> {
    if wave_index == 0 {
        return Err("wave numbers start at 1".into());
    }
    // Check duplicate keys before selecting a byte range from the original input.
    crate::serialization::json::parse::<serde_json::Value>(quest_json)?;
    let source: BTreeMap<String, &RawValue> =
        serde_json::from_str(quest_json).map_err(|error| error.to_string())?;
    let wave = source
        .get(&format!("wave{wave_index}"))
        .map(|value| value.get())
        .filter(|value| value.starts_with('{'))
        .ok_or("missing or invalid wave object")?;
    Ok(wave.as_bytes())
}

/// Resolves the files whose raw contents must match the saved checkpoint.
pub fn input_entries<'a>(
    snapshot: &serde_json::Value,
    manifest: &'a Manifest,
) -> Result<Vec<&'a Entry>, String> {
    let id = snapshot["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("invalid checkpoint QuestID")?;
    let calculation = &snapshot["calculation_master_fingerprints"];
    CalculationFingerprints::deserialize(calculation)
        .map_err(|error| format!("Invalid Quest calculation fingerprints: {error}"))?;
    let display = &snapshot["display_metadata_fingerprints"];
    for key in ["character_quest_display", "skill_quest_display"] {
        if display.get(key).is_none() {
            return Err(format!(
                "Missing Quest checkpoint display fingerprint: {key}"
            ));
        }
    }
    let mut entries = Vec::new();
    for (kind, path, expected, optional) in [
        (
            "quest_json",
            Some(format!("./assets/quest/{id}.json")),
            &snapshot["quest_definition_fingerprint_sha256"],
            false,
        ),
        (
            "formation_csv",
            None,
            &snapshot["formation_fingerprint_sha256"],
            false,
        ),
        ("character_csv", None, &calculation["character"], false),
        ("skill_csv", None, &calculation["skill"], false),
        ("ability_csv", None, &calculation["ability"], false),
        (
            "offline_item_csv",
            None,
            &calculation["offline_item"],
            false,
        ),
        (
            "character_quest_display_json",
            None,
            &display["character_quest_display"],
            true,
        ),
        (
            "skill_quest_display_json",
            None,
            &display["skill_quest_display"],
            true,
        ),
    ] {
        let entry = manifest.files.iter().find(|entry| {
            entry.kind == kind && path.as_ref().is_none_or(|path| entry.path == *path)
        });
        match (entry, expected.as_str()) {
            (Some(entry), Some(hash)) if entry.sha256 == hash => entries.push(entry),
            (None, Some("")) if optional => {}
            _ => return Err(format!("Quest checkpoint input mismatch: {kind}")),
        }
    }
    Ok(entries)
}
