use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) const QUEST_PARTY_PATH: &str = "settings/quest_party.json";

const SETTINGS: [&str; 6] = [
    "settings/config_cfg_override.yaml",
    "config.cnf",
    "settings/quest_start.json",
    "settings/audio_volumes.json",
    "settings/character_display_selections.json",
    "settings/enemy_display_selections.json",
];

const PROTECTED_CACHE_PREFIXES: [&str; 9] = [
    "cache/game_assets/",
    "cache/obsolete_assets/",
    "cache/temp/asset_ops/",
    "cache/temp/asset_repair/",
    "cache/temp/asset_import/",
    "cache/temp/distribution_packages/",
    "cache/temp/quest_party/",
    "cache/temp/user_import/",
    "cache/unknown_resource/",
];

fn user_asset(path: &str, allowed: &BTreeSet<String>) -> bool {
    path.starts_with("assets/")
        && allowed.contains(path)
        && ![
            "assets/scene/",
            "assets/data/",
            "assets/dict/",
            "assets/fallback_assets/",
            "assets/quest/",
            "assets/gacha/",
            "assets/formation/",
            "assets/master_data/",
            "assets/.scene_generated/",
            "assets/.versions/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}
pub(super) fn category(path: &str, allowed: &BTreeSet<String>) -> Option<&'static str> {
    if let Some((id, name)) = path
        .strip_prefix("cache/temp/asset_import/")
        .and_then(|relative| relative.split_once('/'))
        && crate::serialization::json::canonical_u64(id).is_some_and(|value| value > 0)
    {
        return (name == "payload" && allowed.contains(path)).then_some("queued_imports");
    }
    if path == QUEST_PARTY_PATH {
        Some("party")
    } else if path == ".cache/quest.json" {
        Some("checkpoint")
    } else if SETTINGS.contains(&path) {
        Some("settings")
    } else if path.starts_with("cache/")
        && !PROTECTED_CACHE_PREFIXES
            .iter()
            .any(|prefix| path.starts_with(prefix))
    {
        Some("cache")
    } else if user_asset(path, allowed) {
        Some("assets")
    } else {
        None
    }
}
pub fn file_category(path: &str, allowed: &Value) -> Result<Value, &'static str> {
    if !safe_deletion_path(path) {
        return Err("Unsafe deletion path");
    }
    let allowed = parse_asset_allowlist(allowed)?;
    Ok(json!(category(path, &allowed)))
}

pub(super) fn safe_deletion_path(path: &str) -> bool {
    crate::assets::browser_policy::local_path(path) && !path.chars().any(char::is_control)
}

pub(super) fn parse_asset_allowlist(allowed: &Value) -> Result<BTreeSet<String>, &'static str> {
    serde_json::from_value(allowed.clone()).map_err(|_| "Invalid asset allowlist")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_cache_deletion_preserves_recovery_and_retired_asset_files() {
        let allowed = BTreeSet::new();
        for protected in [
            "cache/game_assets/active.json",
            "cache/obsolete_assets/1/portraits/original.png",
            "cache/temp/asset_ops/1/journal.json",
            "cache/temp/asset_repair/1/evidence/0",
            "cache/unknown_resource/assignments.json",
            "cache/unknown_resource/1/source",
        ] {
            assert_eq!(category(protected, &allowed), None, "{protected}");
        }
        assert_eq!(
            category("cache/temp/decode/keys.json", &allowed),
            Some("cache")
        );
    }
}
