use super::categories;
use super::paths::{QUEST_PARTY_PATH, category, parse_asset_allowlist, safe_deletion_path};
use crate::serialization::value::{positive_safe_u64, safe_u64};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const PARTY_RESET_STARTED: &str = "party_reset_started";

pub fn initial_control() -> Value {
    json!({"generation":0,"next_operation_id":1,"pending":null})
}
pub fn guard(control: &Value, expected: &Value) -> Result<Value, &'static str> {
    let generation = safe_u64(&control["generation"]).ok_or("Invalid deletion counter")?;
    positive_safe_u64(&control["next_operation_id"]).ok_or("Invalid deletion counter")?;
    if !control["pending"].is_null() {
        return Err("Local deletion recovery is required");
    }
    if !expected.is_null() && expected.as_u64() != Some(generation) {
        return Err("Local data was deleted; reload this editor");
    }
    Ok(json!(generation))
}
pub fn resume(control: &Value, allowed: &Value) -> Result<Value, &'static str> {
    resume_with_economy(control, allowed, &Value::Null)
}
pub fn resume_with_economy(
    control: &Value,
    allowed: &Value,
    economy: &Value,
) -> Result<Value, &'static str> {
    positive_safe_u64(&control["generation"]).ok_or("Invalid deletion counter")?;
    let next =
        positive_safe_u64(&control["next_operation_id"]).ok_or("Invalid deletion counter")?;
    let journal = &control["pending"];
    positive_safe_u64(&journal["id"])
        .filter(|&id| id < next)
        .ok_or("Invalid deletion journal ID")?;
    let selected = categories(&journal["categories"])?;
    let resetting_party = !journal["party_reset"].is_null();
    if journal
        .get(PARTY_RESET_STARTED)
        .is_some_and(|value| !resetting_party || *value != true)
    {
        return Err("Invalid Quest party reset progress");
    }
    let progress_reset = super::is_progress_reset(
        &json!({"progressReset":journal["progress_reset"]}),
        &selected,
    )?;
    if progress_reset {
        super::validate_progress_reset(economy)?;
        if resetting_party {
            return Err("Unexpected party reset payload");
        }
    }
    if resetting_party {
        let party = &journal["party_reset"];
        if selected.contains("ownership") {
            super::super::party_storage::verify_ownership_reset_party_journal(economy, party)?;
        } else if selected.contains("party") {
            super::super::party_storage::verify_placement_reset_party_journal(economy, party)?;
        } else {
            return Err("Unconfirmed Quest party reset");
        }
    }
    let mut paths = BTreeSet::new();
    let mut allowlist = None;
    for item in journal["files"]
        .as_array()
        .ok_or("Invalid deletion journal files")?
    {
        let path = item["path"].as_str().ok_or("Invalid deletion path")?;
        if !safe_deletion_path(path) {
            return Err("Unsafe deletion path");
        }
        let allowed = allowlist
            .get_or_insert_with(|| parse_asset_allowlist(allowed))
            .as_ref()
            .map_err(|&error| error)?;
        let Some(kind) = category(path, allowed) else {
            return Err("Invalid confirmed deletion file");
        };
        if item["category"].as_str() != Some(kind)
            || !(selected.contains(kind) || (resetting_party && kind == "party"))
            || !paths.insert(path)
            || !crate::assets::browser_policy::hash(&item["sha256"])
            || item["size"].as_u64().is_none()
        {
            return Err("Invalid confirmed deletion file");
        }
    }
    let mut completed = BTreeSet::new();
    for item in journal["completed"]
        .as_array()
        .ok_or("Invalid deletion progress")?
    {
        let path = item.as_str().ok_or("Invalid completed path")?;
        if !paths.contains(path) || !completed.insert(path) {
            return Err("Invalid deletion progress");
        }
    }
    if journal
        .get("party_reset_synced")
        .is_some_and(|value| !resetting_party || paths.contains(QUEST_PARTY_PATH) || *value != true)
    {
        return Err("Invalid Quest party reset progress");
    }
    if !resetting_party
        && !progress_reset
        && paths.contains(QUEST_PARTY_PATH)
        && !completed.contains(QUEST_PARTY_PATH)
    {
        super::require_party_reset_available(economy, &selected)?;
    }
    let synced = journal["inventory_synced"]
        .as_bool()
        .ok_or("Invalid inventory sync state")?;
    let duplicate_reset = journal["duplicate_inventory_reset"] == true;
    if duplicate_reset
        && (!resetting_party || !selected.contains("party") || selected.contains("ownership"))
    {
        return Err("Invalid duplicate inventory reset");
    }
    if !synced && !selected.contains("ownership") && !duplicate_reset {
        return Err("Unconfirmed inventory sync");
    }
    Ok(journal.clone())
}
pub fn progress(mut control: Value, path: &str) -> Result<Value, &'static str> {
    let journal = &mut control["pending"];
    if !journal.is_object() {
        return Err("Missing deletion journal");
    }
    if path == PARTY_RESET_STARTED {
        if journal["party_reset"].is_null() {
            return Err("Unconfirmed Quest party reset");
        }
        journal[PARTY_RESET_STARTED] = json!(true);
    } else if path == "settings/gacha/owned_characters.json" {
        if journal["duplicate_inventory_reset"] != true
            && !journal["categories"]
                .as_array()
                .is_some_and(|a| a.contains(&json!("ownership")))
        {
            return Err("Unconfirmed inventory sync");
        }
        journal["inventory_synced"] = json!(true);
    } else if path == QUEST_PARTY_PATH
        && !journal["party_reset"].is_null()
        && !journal["files"]
            .as_array()
            .is_some_and(|files| files.iter().any(|file| file["path"] == path))
    {
        journal["party_reset_synced"] = json!(true);
    } else {
        if !journal["files"]
            .as_array()
            .is_some_and(|a| a.iter().any(|f| f["path"] == path))
        {
            return Err("Unconfirmed deletion path");
        }
        let done = journal["completed"]
            .as_array_mut()
            .ok_or("Invalid deletion journal")?;
        if !done.iter().any(|entry| entry.as_str() == Some(path)) {
            done.push(json!(path));
        }
    }
    Ok(control)
}
pub fn finish(mut control: Value) -> Result<Value, &'static str> {
    let pending = &control["pending"];
    let done = pending["completed"]
        .as_array()
        .ok_or("Invalid deletion journal")?;
    if pending["inventory_synced"] != true {
        return Err("Deletion has unfinished categories");
    }
    let files = pending["files"]
        .as_array()
        .ok_or("Invalid deletion files")?;
    if has_unfinished_files(files, done) {
        return Err("Deletion has unfinished categories");
    }
    if !pending["party_reset"].is_null()
        && !done.contains(&json!(QUEST_PARTY_PATH))
        && pending["party_reset_synced"] != true
    {
        return Err("Quest party reset is incomplete");
    }
    control["pending"] = Value::Null;
    Ok(control)
}

fn has_unfinished_files(files: &[Value], done: &[Value]) -> bool {
    // Small journals can use direct comparisons without allocating a path index.
    const LINEAR_LOOKUP_LIMIT: usize = 16;
    if files.len().min(done.len()) <= LINEAR_LOOKUP_LIMIT {
        return files.iter().any(|file| !done.contains(&file["path"]));
    }

    let completed_paths: BTreeSet<_> = done.iter().filter_map(Value::as_str).collect();
    files.iter().any(|file| {
        let path = &file["path"];
        // Preserve the original JSON comparison for journals with a non-string path.
        match path.as_str() {
            Some(path) => !completed_paths.contains(path),
            None => !done.contains(path),
        }
    })
}
