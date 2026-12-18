use super::browser_policy::{hash, import_candidate, import_extension, local_path, safe_asset};
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::Value;
use std::collections::BTreeSet;

pub fn destinations(value: &Value) -> Result<Value, &'static str> {
    let paths = value
        .as_array()
        .filter(|paths| !paths.is_empty())
        .ok_or("Asset operation has no destinations")?;
    let mut sorted = BTreeSet::new();
    for path in paths {
        let path = path
            .as_str()
            .filter(|path| path.strip_prefix("./assets/").is_some_and(safe_asset))
            .ok_or("Invalid asset operation destination")?;
        if !sorted.insert(path) {
            return Err("Duplicate asset operation destination");
        }
    }
    Ok(serde_json::json!(sorted))
}

pub fn validate(text: &str, directory_id: u64) -> Result<Value, &'static str> {
    let journal: Value =
        crate::serialization::json::parse(text).map_err(|_| "Invalid asset operation JSON")?;
    if journal["schema_version"].as_u64() != Some(2)
        || !(1..=MAX_SAFE_INTEGER).contains(&directory_id)
        || journal["operation_id"].as_u64() != Some(directory_id)
        || !matches!(
            journal["kind"].as_str(),
            Some("multi_path_import" | "character_set_replace")
        )
        || !matches!(
            journal["phase"].as_str(),
            Some("prepared" | "staged" | "installed" | "committed" | "restoring")
        )
    {
        return Err("Invalid asset operation identity or phase");
    }

    let entries = journal["entries"]
        .as_array()
        .filter(|entries| !entries.is_empty())
        .ok_or("Asset operation has no entries")?;
    if let Some(metadata) = journal.get("verification") {
        validate_verification(metadata, entries)?;
    }
    let operation_root = format!("./cache/temp/asset_ops/{directory_id}/");
    let mut last_destination = "";
    let mut backups = BTreeSet::new();
    for entry in entries {
        let path = entry["destination_path"]
            .as_str()
            .and_then(|path| path.strip_prefix("./assets/"))
            .filter(|path| safe_asset(path) && *path > last_destination)
            .ok_or("Invalid or unsorted asset operation destination")?;
        last_destination = path;
        if !hash(&entry["new_sha256"])
            || !entry["new_size_bytes"]
                .as_u64()
                .is_some_and(|size| (1..=MAX_SAFE_INTEGER).contains(&size))
        {
            return Err("Invalid asset operation content");
        }
        match entry["previous_existed"].as_bool() {
            Some(true) => {
                let backup = entry["backup_path"]
                    .as_str()
                    .and_then(|path| path.strip_prefix(&operation_root))
                    .filter(|path| local_path(path) && *path != "journal.json")
                    .ok_or("Invalid asset operation backup path")?;
                if !backups.insert(backup) || !hash(&entry["previous_sha256"]) {
                    return Err("Invalid or duplicate asset operation backup");
                }
            }
            Some(false)
                if entry.get("backup_path").is_some_and(Value::is_null)
                    && entry.get("previous_sha256").is_some_and(Value::is_null) => {}
            _ => return Err("Invalid asset operation previous state"),
        }
    }
    Ok(journal)
}

fn validate_verification(metadata: &Value, entries: &[Value]) -> Result<(), &'static str> {
    let filename = &metadata["original_filename"];
    let extension = filename
        .as_str()
        .and_then(import_extension)
        .ok_or("Invalid verification filename")?;
    for key in ["import_id", "dictionary_generation_id"] {
        if metadata[key]
            .as_u64()
            .is_none_or(|id| !(1..=MAX_SAFE_INTEGER).contains(&id))
        {
            return Err("Invalid verification identity");
        }
    }
    if metadata["approved_at"]
        .as_u64()
        .is_none_or(|time| time > MAX_SAFE_INTEGER)
        || !metadata
            .get("candidate_group_sha256")
            .is_some_and(|group| group.is_null() || hash(group))
    {
        return Err("Invalid verification approval");
    }
    for entry in entries {
        let destination = entry["destination_path"].as_str();
        let destination_matches = if extension == "html" {
            destination
                .and_then(|path| path.rsplit_once('.'))
                .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("html"))
        } else {
            destination.and_then(import_extension) == Some(extension)
        };
        if !import_candidate(filename, &entry["new_size_bytes"])?.is_null() || !destination_matches
        {
            return Err("Invalid verification destination");
        }
    }
    Ok(())
}
