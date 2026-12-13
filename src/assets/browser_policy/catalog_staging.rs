use serde_json::{Value, json};
use std::collections::BTreeSet;

const INVALID_PUBLISHED_DATA: &str = "invalid_published_data";
pub(super) const FEATURE_KINDS: [&str; 3] = ["quest_json", "quest_routes_json", "gacha_json"];

pub(super) fn valid_unavailable_entries(entries: &Value, unavailable: &Value) -> bool {
    let Some(unavailable) = unavailable.as_array() else {
        return false;
    };
    if unavailable.is_empty() {
        return true;
    }
    let Some(entries) = entries.as_array() else {
        return false;
    };
    let allowed: BTreeSet<_> = entries
        .iter()
        .filter(|entry| {
            entry[1]
                .as_str()
                .is_some_and(|kind| FEATURE_KINDS.contains(&kind))
        })
        .filter_map(|entry| entry[0].as_str())
        .collect();
    unavailable
        .iter()
        .all(|path| path.as_str().is_some_and(|path| allowed.contains(path)))
}

pub(super) fn stage_failures(
    failures: &Value,
    previous_unavailable: &Value,
    preserves_revision: bool,
    reject_partial: bool,
) -> Result<Value, &'static str> {
    let failures = failures
        .as_array()
        .ok_or("Invalid catalog staging failures")?;
    if failures.is_empty() {
        return Ok(Value::Null);
    }
    let preserves_previous = if preserves_revision && !reject_partial {
        let previous: BTreeSet<_> = previous_unavailable
            .as_array()
            .ok_or("Invalid unavailable catalog entries")?
            .iter()
            .filter_map(Value::as_str)
            .collect();
        failures.iter().all(|entry| {
            entry[0]
                .as_str()
                .is_some_and(|path| previous.contains(path))
        })
    } else {
        false
    };
    if !reject_partial && (previous_unavailable.is_null() || preserves_previous) {
        return Ok(Value::Null);
    }
    let failure_index = failures
        .iter()
        .position(|entry| entry[1] == INVALID_PUBLISHED_DATA)
        .unwrap_or(0);
    let reject_revision = failures
        .iter()
        .all(|entry| entry[1] == INVALID_PUBLISHED_DATA);
    Ok(json!({"failureIndex":failure_index,"rejectRevision":reject_revision}))
}
