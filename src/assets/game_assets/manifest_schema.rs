use crate::assets::character_source;
use crate::serialization::valid_sha256;
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const MANIFEST_SCHEMA_VERSION: u8 = 1;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u8,
    pub files: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub path: String,
    pub kind: String,
    pub size_bytes: u64,
    pub sha256: String,
}

fn validated_manifest_path<'a>(
    full_path: &'a str,
    previous: Option<&str>,
) -> Result<&'a str, &'static str> {
    let path = full_path.strip_prefix("./assets/").ok_or("invalid_path")?;
    if character_source::local_collection_path(path) {
        return Err("local_character_collection_in_distribution");
    }
    if path.is_empty()
        || path
            .split('/')
            .next()
            .is_some_and(|root| root.eq_ignore_ascii_case(".versions"))
        || path.chars().any(char::is_control)
        || path.contains(['\\', ':', '?', '#', '%'])
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || previous.is_some_and(|value| value >= full_path)
    {
        return Err("invalid_path_or_order");
    }
    Ok(path)
}

fn auxiliary_kind(path: &str) -> Option<&'static str> {
    match path {
        "data/character/character_quest_display.json" => Some("character_quest_display_json"),
        "data/skill/skill_quest_display.json" => Some("skill_quest_display_json"),
        _ if path.starts_with("data/quest_metadata/") => Some("quest_metadata_json"),
        _ => None,
    }
}

pub fn manifest(text: &str) -> Result<Manifest, String> {
    let manifest: Manifest = crate::serialization::json::parse(text)?;
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION || manifest.files.is_empty() {
        return Err("invalid_manifest".into());
    }
    let mut previous: Option<&str> = None;
    let mut masters = BTreeSet::new();
    for entry in &manifest.files {
        let path = validated_manifest_path(&entry.path, previous)?;
        previous = Some(&entry.path);
        if auxiliary_kind(path).is_some_and(|kind| kind != entry.kind) {
            return Err("invalid_auxiliary_kind".into());
        }
        if (entry.size_bytes == 0 && entry.kind != "repository_data")
            || entry.size_bytes > MAX_SAFE_INTEGER
            || !valid_sha256(&entry.sha256)
        {
            return Err("invalid_size_or_hash".into());
        }
        validate_entry_kind(entry, path, &mut masters)?;
    }
    Ok(manifest)
}

fn master_csv_path_matches(kind: &str, path: &str) -> bool {
    match kind {
        "character_csv" => path == "data/character/character_master.csv",
        "skill_csv" => path == "data/skill/skill_master.csv",
        "ability_csv" => path == "data/ability/ability_master.csv",
        "tactics_csv" => path == "data/tactics/tactics_master.csv",
        "offline_item_csv" => path.starts_with("data/") && path.ends_with(".csv"),
        _ => false,
    }
}

fn validate_entry_kind<'a>(
    entry: &'a Entry,
    path: &str,
    masters: &mut BTreeSet<&'a str>,
) -> Result<(), String> {
    match entry.kind.as_str() {
        "scene_json" => {
            let name = path
                .strip_prefix("scene/")
                .and_then(|p| p.strip_suffix(".json"))
                .ok_or("invalid_scene_path")?;
            if name == "scene_index"
                || name.contains('/')
                || name.is_empty()
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                || !name.as_bytes()[0].is_ascii_lowercase()
            {
                return Err("invalid_scene_path".into());
            }
        }
        "fallback_asset" => {
            if !path.starts_with("fallback_assets/")
                || !path.ends_with(".png") && !path.ends_with(".jpg")
            {
                return Err("unsupported_fallback_path_or_format".into());
            }
        }
        "display_dictionary" => {
            if !path.ends_with(".json")
                || [
                    "scene/",
                    "data/",
                    "quest/",
                    "gacha/",
                    "fallback_assets/",
                    "dict/",
                ]
                .iter()
                .any(|prefix| path.starts_with(prefix))
            {
                return Err("invalid_display_dictionary_path".into());
            }
        }
        "formation_csv" => {
            if entry.path != "./assets/data/formation/formation.csv"
                || !masters.insert(entry.kind.as_str())
            {
                return Err("invalid_formation_path_or_duplicate".into());
            }
        }
        "character_csv" | "skill_csv" | "ability_csv" | "tactics_csv" | "offline_item_csv" => {
            if !master_csv_path_matches(&entry.kind, path) || !masters.insert(entry.kind.as_str()) {
                return Err("invalid_master_path_or_duplicate_kind".into());
            }
        }
        "gacha_json" => {
            crate::assets::gacha_source::identity(&entry.path)?;
        }
        "quest_metadata_json" => {
            quest_metadata_id(&entry.path)?;
        }
        "character_quest_display_json" | "skill_quest_display_json" => {
            if auxiliary_kind(path) != Some(entry.kind.as_str()) {
                return Err("invalid_quest_display_path".into());
            }
        }
        "quest_json" => {
            quest_id(&entry.path)?;
        }
        "quest_rewards_json" => {
            if !path.ends_with(".json")
                || ["scene/", "master_data/", "fallback_assets/"]
                    .iter()
                    .any(|prefix| path.starts_with(prefix))
            {
                return Err("invalid_catalog_path".into());
            }
        }
        "asset_dictionary"
            if [
                "dict/png/assets_dict.json",
                "dict/jpg/assets_dict.json",
                "dict/hca/assets_dict.json",
                "dict/usm/assets_dict.json",
                "dict/plist/assets_dict.json",
                "dict/exportjson/assets_dict.json",
            ]
            .contains(&path) => {}
        "repository_data" if reserved_repository_path(path) => {}
        _ => return Err("unsupported_kind".into()),
    }
    Ok(())
}

fn reserved_repository_path(path: &str) -> bool {
    !path.starts_with("dict/generations/")
        && path != "dict/active.json"
        && !path.starts_with("fallback_assets/")
        && !path.starts_with("gacha/")
        && !path.starts_with("quest/")
        && (!path.starts_with("scene/") || path == "scene/scene_index.json")
        && !path.starts_with("dict/png/")
        && !path.starts_with("dict/jpg/")
        && !path.starts_with("dict/hca/")
        && !path.starts_with("dict/usm/")
        && !path.starts_with("dict/plist/")
        && !path.starts_with("dict/exportjson/")
}

pub fn quest_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/quest/")
        .and_then(|path| path.strip_suffix(".json"))
        .ok_or("invalid_quest_path")?;
    crate::serialization::json::canonical_u32(id)
}

pub(in crate::assets) fn quest_metadata_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/data/quest_metadata/")
        .and_then(|name| name.strip_suffix(".json"))
        .ok_or("invalid_quest_metadata_path")?;
    crate::serialization::json::canonical_u32(id)
}
