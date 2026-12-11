//! Release expectations identify Client-managed data independently of the Client build version.
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

mod manifest_schema;
mod references;

pub(super) use manifest_schema::quest_metadata_id;
pub use manifest_schema::{Entry, Manifest, manifest, quest_id};
use references::{validate_display_dictionary, validate_references};

#[derive(Default, Serialize)]
pub struct Sources {
    pub tactics: BTreeMap<u32, crate::assets::tactics_source::TacticsSource>,
    pub abilities: BTreeMap<u32, crate::assets::ability_source::AbilitySource>,
    #[serde(skip)]
    pub ability_battle_values: BTreeMap<u32, crate::assets::ability_source::BattleValues>,
    pub gacha_tables: BTreeMap<String, crate::assets::gacha_source::Table>,
    #[serde(skip)]
    pub gacha_table_fingerprints: BTreeMap<String, String>,
    pub gacha_blockers: BTreeMap<String, BTreeSet<String>>,
    pub formations: BTreeMap<u32, crate::assets::formation_source::Formation>,
    pub formation_fingerprint_sha256: Option<String>,
    pub characters: BTreeMap<u32, crate::assets::character_source::CharacterSource>,
    pub skills: BTreeMap<u32, crate::assets::master_source::SkillSource>,
    #[serde(skip)]
    pub skill_battle_values: BTreeMap<u32, crate::assets::master_source::BattleValues>,
    #[serde(skip)]
    pub character_attack_effects: BTreeMap<u32, Option<i32>>,
    #[serde(skip)]
    pub skill_voices: BTreeMap<u32, Option<i32>>,
    pub quest_enemies: BTreeMap<u32, BTreeMap<String, crate::quest::data::EnemyData>>,
    #[serde(skip)]
    pub quest_metadata: BTreeMap<u32, crate::quest::metadata::Metadata>,
    #[serde(skip)]
    pub quest_waves: BTreeMap<u32, Vec<crate::quest::placement::Placement>>,
    pub quest_blockers: BTreeMap<u32, BTreeSet<String>>,
    pub items: BTreeMap<String, crate::quest::data::OfflineItem>,
    pub rewards: BTreeMap<String, Vec<crate::quest::data::Reward>>,
    #[serde(skip)]
    pub quest_reward_sources: BTreeMap<String, QuestRewardSource>,
    pub quest_paths: BTreeMap<u32, String>,
    pub blockers: BTreeSet<String>,
}

pub struct QuestRewardSource {
    pub path: String,
    pub sha256: String,
}

pub fn is_catalog_text(kind: &str) -> bool {
    !matches!(
        kind,
        "fallback_asset" | "repository_data" | "asset_dictionary"
    )
}

pub fn sources(manifest: &Manifest, files: &BTreeMap<String, String>) -> Result<Sources, String> {
    sources_with_invalid_text(manifest, files, &BTreeSet::new())
}

pub(super) fn sources_with_invalid_text(
    manifest: &Manifest,
    files: &BTreeMap<String, String>,
    invalid_text: &BTreeSet<String>,
) -> Result<Sources, String> {
    let declared: BTreeSet<_> = manifest
        .files
        .iter()
        .filter(|entry| is_catalog_text(&entry.kind))
        .map(|entry| &entry.path)
        .collect();
    if files
        .keys()
        .chain(invalid_text)
        .any(|path| !declared.contains(path))
    {
        return Err("file_set_mismatch".into());
    }
    let mut result = Sources::default();
    let mut kinds = BTreeSet::new();
    for entry in &manifest.files {
        // Binary images are checked at the byte/decoder boundary, outside the text catalog.
        if !is_catalog_text(&entry.kind) {
            continue;
        }
        if invalid_text.contains(&entry.path) {
            record_unavailable_source(&mut result, entry, true)?;
            if entry.kind != "gacha_json" {
                kinds.insert(entry.kind.as_str());
            }
            continue;
        }
        let Some(text) = files.get(&entry.path) else {
            record_unavailable_source(&mut result, entry, false)?;
            continue;
        };
        kinds.insert(entry.kind.as_str());
        parse_source(&mut result, entry, text)
            .map_err(|error| format!("{}: {error}", entry.path))?;
    }
    for required in [
        "character_csv",
        "skill_csv",
        "ability_csv",
        "tactics_csv",
        "formation_csv",
        "quest_json",
        "quest_rewards_json",
        "offline_item_csv",
    ] {
        if !kinds.contains(required) {
            result.blockers.insert(format!("missing_{required}"));
        }
    }
    result.skill_battle_values = result
        .skills
        .values()
        .map(|skill| Ok::<_, String>((skill.id, skill.battle_values()?)))
        .collect::<Result<_, _>>()?;
    validate_references(&mut result, files)?;
    for entry in &manifest.files {
        match entry.kind.as_str() {
            "character_quest_display_json" => {
                result.character_attack_effects =
                    validate_display_dictionary(false, &files[&entry.path], |id| {
                        result.characters.contains_key(id)
                    })?;
            }
            "skill_quest_display_json" => {
                result.skill_voices =
                    validate_display_dictionary(true, &files[&entry.path], |id| {
                        result.skills.contains_key(id)
                    })?;
            }
            _ => {}
        }
    }
    Ok(result)
}

fn record_unavailable_source(
    result: &mut Sources,
    entry: &Entry,
    invalid_utf8: bool,
) -> Result<(), String> {
    let (id, reason) = match entry.kind.as_str() {
        "quest_json" => {
            let id = quest_id(&entry.path)?;
            result.quest_paths.insert(id, entry.path.clone());
            let reason = if invalid_utf8 {
                "invalid_quest_definition:invalid_utf8"
            } else {
                "unavailable_quest_definition"
            };
            (id, reason)
        }
        "quest_metadata_json" => {
            let reason = if invalid_utf8 {
                "invalid_quest_metadata:invalid_utf8"
            } else {
                "unavailable_quest_metadata"
            };
            (quest_metadata_id(&entry.path)?, reason)
        }
        "gacha_json" => {
            let reason = if invalid_utf8 {
                "invalid_gacha_table:invalid_utf8"
            } else {
                "unavailable_gacha_table"
            };
            result
                .gacha_blockers
                .entry(entry.path.clone())
                .or_default()
                .insert(reason.into());
            return Ok(());
        }
        // Fixed Build Runtime checks installed Scene bytes in the Scene loader.
        "scene_json" if !invalid_utf8 => return Ok(()),
        _ if invalid_utf8 => return Err(format!("{}: invalid_utf8", entry.path)),
        _ => return Err("missing_file".into()),
    };
    result
        .quest_blockers
        .entry(id)
        .or_default()
        .insert(reason.into());
    Ok(())
}

impl Sources {
    pub(super) fn validate_party_skill_logic(
        &self,
        party: &crate::quest::party::Snapshot,
    ) -> Result<(), String> {
        for member in &party.members {
            let character = self
                .characters
                .get(&member.character_id)
                .ok_or("Unknown Quest CharacterID")?;
            for id in character.loadout.skill_ids().iter() {
                if let Some(rule) = self
                    .skills
                    .get(id)
                    .and_then(|skill| skill.unresolved_rule())
                {
                    return Err(format!("blocked_spec:{rule}:SkillID={id}"));
                }
            }
        }
        Ok(())
    }
}

fn parse_source(result: &mut Sources, entry: &Entry, text: &str) -> Result<(), String> {
    match entry.kind.as_str() {
        "quest_metadata_json" => {
            let id = quest_metadata_id(&entry.path)?;
            match crate::quest::metadata::Metadata::parse(id, text) {
                Ok(metadata) => {
                    result.quest_metadata.insert(id, metadata);
                }
                Err(error) => {
                    result
                        .quest_blockers
                        .entry(id)
                        .or_default()
                        .insert(format!("invalid_quest_metadata:{error}"));
                }
            }
        }
        "character_quest_display_json" | "skill_quest_display_json" => {}
        "scene_json" => {
            let name = entry
                .path
                .strip_prefix("./assets/scene/")
                .and_then(|p| p.strip_suffix(".json"))
                .ok_or("invalid_scene_path")?;
            crate::ui::scene::Scene::parse(text, name)?;
        }
        "display_dictionary" => {
            let values: BTreeMap<String, u32> = crate::serialization::json::parse(text)?;
            for id in values.keys() {
                crate::serialization::json::canonical_u32(id)?;
            }
        }
        "gacha_json" => match crate::serialization::json::parse(text) {
            Ok(table) => {
                result.gacha_tables.insert(entry.path.clone(), table);
                result
                    .gacha_table_fingerprints
                    .insert(entry.path.clone(), entry.sha256.clone());
            }
            Err(_) => {
                result
                    .gacha_blockers
                    .entry(entry.path.clone())
                    .or_default()
                    .insert("invalid_gacha_table".into());
            }
        },
        "formation_csv" => {
            result.formations = crate::assets::formation_source::parse(text)?;
            result.formation_fingerprint_sha256 = Some(entry.sha256.clone());
        }
        "character_csv" => result.characters = crate::assets::character_source::parse(text)?,
        "skill_csv" => {
            result.skills = crate::assets::master_source::parse_published_csv(text)?
                .into_iter()
                .map(|record| (record.id, record))
                .collect();
        }
        "ability_csv" => {
            result.abilities = crate::assets::ability_source::parse(text)?;
            result.ability_battle_values = result
                .abilities
                .iter()
                .filter_map(|(&id, source)| source.battle_values().map(|values| (id, values)))
                .collect();
        }
        "tactics_csv" => {
            result.tactics = crate::assets::tactics_source::parse(text)?;
        }
        "offline_item_csv" => {
            result.items = crate::assets::offline_item_source::parse(text)?;
        }
        "quest_rewards_json" => {
            let catalog: crate::quest::data::RewardCatalog =
                crate::serialization::json::parse(text)?;
            for (quest, rewards) in catalog.quest_rewards {
                crate::serialization::json::canonical_u32(&quest)?;
                if let std::collections::btree_map::Entry::Vacant(slot) =
                    result.rewards.entry(quest.clone())
                {
                    slot.insert(rewards);
                    result.quest_reward_sources.insert(
                        quest,
                        QuestRewardSource {
                            path: entry.path.clone(),
                            sha256: entry.sha256.clone(),
                        },
                    );
                } else {
                    return Err(format!(
                        "duplicate_catalog_id: QuestID {quest} in {}",
                        entry.path
                    ));
                }
            }
        }
        "quest_json" => {
            result
                .quest_paths
                .insert(quest_id(&entry.path)?, entry.path.clone());
        }
        _ => return Err("unsupported_kind".into()),
    }
    Ok(())
}
