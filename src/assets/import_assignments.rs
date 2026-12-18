use super::browser_policy::{hash, local_path};
use crate::serialization::json::canonical_positive_safe_u64;
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Value, json};

fn item(record: &Value) -> Result<(), &'static str> {
    let target = record
        .get("target_id")
        .ok_or("Missing asset assignment target")?;
    match record["category"].as_str() {
        Some("BGM" | "SE" | "Voice") if target.is_null() => {}
        Some("Character" | "SD Character" | "Character Icon")
            if target.as_u64().is_some_and(|id| id < u64::from(u32::MAX)) => {}
        _ => return Err("Invalid asset assignment category or target"),
    }
    if !hash(&record["content_sha256"])
        || record["original_filename"]
            .as_str()
            .is_none_or(|name| name.is_empty() || name.contains('/'))
        || record["current_path"]
            .as_str()
            .is_none_or(|path| !local_path(path))
        || !matches!(
            record["dictionary_status"].as_str(),
            Some("unmatched" | "matched_pending_confirmation" | "invalid")
        )
        || !record["assigned_path"].is_string()
        || record["created_at"]
            .as_u64()
            .is_none_or(|time| time > MAX_SAFE_INTEGER)
    {
        return Err("Invalid asset assignment record");
    }
    Ok(())
}

pub fn validate(text: &str) -> Result<Value, &'static str> {
    let assignments: Value =
        crate::serialization::json::parse(text).map_err(|_| "Invalid asset assignments JSON")?;
    if assignments["schema_version"].as_u64() != Some(2) {
        return Err("Invalid asset assignments schema");
    }
    let items = assignments["items"]
        .as_object()
        .ok_or("Invalid asset assignments collection")?;
    for (key, record) in items.iter() {
        if canonical_positive_safe_u64(key).is_none() {
            return Err("Invalid asset assignment ID");
        }
        item(record)?;
    }
    Ok(assignments)
}

pub fn add(text: &str, id: u64, record: &Value) -> Result<Value, &'static str> {
    let mut assignments = validate(text)?;
    if !(1..=MAX_SAFE_INTEGER).contains(&id) {
        return Err("Invalid asset import ID");
    }
    item(record)?;
    let items = assignments["items"]
        .as_object_mut()
        .ok_or("Invalid asset assignments collection")?;
    let key = id.to_string();
    if items.contains_key(&key)
        || record["current_path"] != json!(format!("cache/unknown_resource/{id}/source"))
        || record["dictionary_status"] != "unmatched"
        || record["assigned_path"] != ""
    {
        return Err("Invalid new pending asset assignment");
    }
    items.insert(key, record.clone());
    Ok(assignments)
}

pub fn remove(text: &str, id: u64) -> Result<Value, &'static str> {
    let mut assignments = validate(text)?;
    assignments["items"]
        .as_object_mut()
        .and_then(|items| items.remove(&id.to_string()))
        .ok_or("Pending asset assignment no longer exists")?;
    Ok(assignments)
}
