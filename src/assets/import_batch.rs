use super::browser_policy::{hash, safe_asset};
use crate::serialization::value::{MAX_SAFE_INTEGER, positive_safe_u64};
use serde_json::Value;
use std::collections::BTreeSet;

const MAX_ITEMS: usize = 256;

pub fn validate(batch: &Value) -> Result<Value, &'static str> {
    let operation =
        positive_safe_u64(&batch["operation_id"]).ok_or("Invalid asset import operation ID")?;
    if batch["schema_version"].as_u64() != Some(1)
        || positive_safe_u64(&batch["job_id"]).is_none()
        || positive_safe_u64(&batch["attempt_id"]).is_none()
        || !matches!(
            batch["phase"].as_str(),
            Some("planned" | "prepared" | "committed")
        )
        || !batch
            .get("dictionary_generation_id")
            .is_some_and(|value| value.is_null() || positive_safe_u64(value).is_some())
    {
        return Err("Invalid asset import batch");
    }
    let items = batch["items"]
        .as_array()
        .filter(|items| (1..=MAX_ITEMS).contains(&items.len()))
        .ok_or("Invalid asset import batch size")?;
    let mut previous_id = 0;
    let mut destinations = BTreeSet::new();
    for item in items {
        let import_id = positive_safe_u64(&item["import_id"])
            .filter(|id| *id > previous_id)
            .ok_or("Invalid or unsorted import item ID")?;
        previous_id = import_id;
        let item_paths = validate_item(item, operation, import_id, batch["phase"] == "committed")?;
        if batch["dictionary_generation_id"].is_null()
            || item_paths
                .into_iter()
                .any(|path| !destinations.insert(path))
        {
            return Err("Missing dictionary or overlapping import destination");
        }
    }
    Ok(batch.clone())
}

fn validate_item(
    item: &Value,
    operation: u64,
    import_id: u64,
    committed: bool,
) -> Result<Vec<&str>, &'static str> {
    let direct = match item["mode"].as_str() {
        Some("direct") => true,
        Some("payload") => false,
        _ => return Err("Invalid asset import mode"),
    };
    let native_move = item.get("native_move");
    let result = item
        .get("result_on_commit")
        .ok_or("Missing asset import result")?;
    let successful = matches!(
        result.as_str(),
        Some("new_saved" | "overwritten" | "identical")
    );
    if item["approved_at"]
        .as_u64()
        .is_none_or(|time| time > MAX_SAFE_INTEGER)
        || !item
            .get("candidate_group_sha256")
            .is_some_and(|group| group.is_null() || (!direct && hash(group)))
        || !item
            .get("reason")
            .is_some_and(|reason| reason.is_null() || reason.is_string())
        || (!result.is_null() && (!committed || (!successful && result != "failed")))
        || native_move.is_some_and(|value| direct || value != true)
    {
        return Err("Invalid asset import item");
    }
    let entries = item["entries"]
        .as_array()
        .filter(|entries| {
            !entries.is_empty() && (!(direct || native_move.is_some()) || entries.len() == 1)
        })
        .ok_or("Invalid asset import entries")?;
    let mut paths = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let path = entry["destination_path"]
            .as_str()
            .filter(|path| path.strip_prefix("./assets/").is_some_and(safe_asset))
            .filter(|path| paths.last().is_none_or(|previous| path > previous))
            .ok_or("Invalid or unsorted import destination")?;
        let backup = format!("./cache/temp/asset_ops/{operation}/{import_id}/backup/{index}");
        validate_entry(entry, &backup, direct, native_move.is_some(), successful)?;
        paths.push(path);
    }
    Ok(paths)
}

fn validate_entry(
    entry: &Value,
    backup: &str,
    direct: bool,
    native_move: bool,
    successful: bool,
) -> Result<(), &'static str> {
    let existed = entry["previous_existed"]
        .as_bool()
        .ok_or("Missing previous state")?;
    let write = entry["write_required"]
        .as_bool()
        .ok_or("Missing write decision")?;
    if positive_safe_u64(&entry["new_size_bytes"]).is_none()
        || !entry
            .get("new_sha256")
            .is_some_and(|digest| hash(digest) || (direct && !successful && digest.is_null()))
        || ((direct || native_move) && existed)
        || (!existed && !write)
    {
        return Err("Invalid asset import entry");
    }
    let previous = entry
        .get("previous_sha256")
        .ok_or("Missing previous digest")?;
    let backup_path = entry.get("backup_path").ok_or("Missing backup path")?;
    if existed
        && hash(previous)
        && (if write {
            backup_path == backup
        } else {
            backup_path.is_null() && previous == &entry["new_sha256"]
        })
        || !existed && previous.is_null() && backup_path.is_null()
    {
        Ok(())
    } else {
        Err("Invalid asset import backup or previous digest")
    }
}
