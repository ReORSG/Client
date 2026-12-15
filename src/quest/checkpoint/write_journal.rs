use crate::quest::party_storage::SAVED_PARTY_COUNT;
use crate::serialization::valid_sha256;
use serde::Serialize;
use serde_json::{Value, json};

const SCHEMA_VERSION: u64 = 1;
const INVALID: &str = "invalid_checkpoint_write_record";
// SHA-256 of the empty placeholder created by opening a new OPFS destination.
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[derive(Serialize)]
struct CheckpointWrite<'a> {
    schema_version: u64,
    previous_sha256: &'a Value,
    next_sha256: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    party_id: Option<u32>,
}

fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(valid_sha256)
}

fn optional_hash(value: &Value) -> bool {
    value.is_null() || hash(value)
}

fn snapshot_hash(value: &Value) -> bool {
    value != EMPTY_SHA256 && hash(value)
}

fn saved_party_id(value: &Value) -> Option<u32> {
    let id = u32::try_from(value.as_u64()?).ok()?;
    (1..=SAVED_PARTY_COUNT).contains(&id).then_some(id)
}

pub(crate) fn create(previous: &Value, next: &Value, party: &Value) -> Result<Value, &'static str> {
    let party_id = saved_party_id(party);
    if !(previous.is_null() || snapshot_hash(previous))
        || !snapshot_hash(next)
        || !party.is_null() && (party_id.is_none() || !previous.is_null())
    {
        return Err(INVALID);
    }
    serde_json::to_string(&CheckpointWrite {
        schema_version: SCHEMA_VERSION,
        previous_sha256: previous,
        next_sha256: next,
        party_id,
    })
    .map(Value::String)
    .map_err(|_| INVALID)
}

pub(crate) fn recover(text: &str, current: &Value) -> Result<Value, &'static str> {
    let record: Value = crate::serialization::json::parse(text).map_err(|_| INVALID)?;
    let previous = record
        .get("previous_sha256")
        .filter(|value| value.is_null() || snapshot_hash(value))
        .ok_or(INVALID)?;
    let next = &record["next_sha256"];
    let party = record.get("party_id");
    if record
        .as_object()
        .is_none_or(|record| record.len() != 3 + usize::from(party.is_some()))
        || party.is_some_and(|id| !previous.is_null() || saved_party_id(id).is_none())
        || record["schema_version"].as_u64() != Some(SCHEMA_VERSION)
        || !snapshot_hash(next)
        || !optional_hash(current)
    {
        return Err(INVALID);
    }
    let action = if current == previous || current == next {
        "finish"
    } else if previous.is_null() && current.as_str() == Some(EMPTY_SHA256) {
        "discard_empty"
    } else if current.is_null() || current.as_str() == Some(EMPTY_SHA256) {
        // Restoring a missing file can itself be interrupted after OPFS creates the empty handle.
        "restore"
    } else {
        "preserve"
    };
    let mut recovery = json!({"action":action, "previous_sha256":previous});
    if let Some(party) = party.filter(|_| current == next) {
        recovery["party_id"] = party.clone();
    }
    Ok(recovery)
}
