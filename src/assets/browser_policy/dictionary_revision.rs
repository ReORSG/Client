use super::{DICTIONARY_EXTENSIONS, MAX_SAFE_INTEGER, hash};
use crate::assets::release_source;
use serde_json::{Value, json};

pub(super) fn dictionary_generation(text: &str) -> Result<Value, &'static str> {
    let record: Value = crate::serialization::json::parse(text)
        .map_err(|_| "Invalid dictionary generation JSON")?;
    validate_generation(&record)?;
    Ok(record)
}

pub(super) fn dictionary_publication_record(
    staged: &Value,
    revision: &Value,
    commit: &Value,
    tag: &Value,
    release: &Value,
) -> Result<Value, &'static str> {
    let files = DICTIONARY_EXTENSIONS
        .iter()
        .map(|extension| {
            let file = &staged["files"][*extension];
            (
                (*extension).to_owned(),
                json!({"sha256":file["sha256"], "size_bytes":file["sizeBytes"]}),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let mut record = json!({
        "generation_id":staged["generationId"], "active_revision":revision,
        "commit_sha":commit, "release_tag":tag,
        "validation_level":staged["validationLevel"], "files":files,
    });
    for (source, target) in [
        ("version", "dictionary_version"),
        ("schema", "dictionary_schema_version"),
        ("hash", "manifest_sha256"),
    ] {
        if let Some(value) = release.get(source) {
            record[target] = value.clone();
        }
    }
    validate_generation(&record)?;
    Ok(record)
}

fn validate_generation(record: &Value) -> Result<(), &'static str> {
    validate_generation_metadata(record)?;
    validate_generation_files(&record["files"])
}

fn next_revision(current: u64) -> Option<u64> {
    // A generation starts at revision 1 and each publication adds 1.
    current
        .checked_add(1)
        .filter(|revision| *revision <= MAX_SAFE_INTEGER)
}

pub(super) fn dictionary_publication_revision(
    generation_id: &Value,
    level: &Value,
    current: &Value,
) -> Result<Value, &'static str> {
    if !generation_id
        .as_u64()
        .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        || !matches!(level.as_str(), Some("schema_only" | "digest_verified"))
    {
        return Err("Invalid dictionary generation");
    }
    let current = if current.is_null() {
        0
    } else {
        current
            .as_u64()
            .ok_or("Dictionary active revision exhausted")?
    };
    next_revision(current)
        .map(Value::from)
        .ok_or("Dictionary active revision exhausted")
}

pub(super) fn dictionary_replacement(previous: &str, next: &str) -> Result<Value, &'static str> {
    let previous = dictionary_generation(previous)?;
    let next = dictionary_generation(next)?;
    if previous["active_revision"].as_u64().and_then(next_revision)
        != next["active_revision"].as_u64()
        || previous["generation_id"] == next["generation_id"]
    {
        return Err("素材辞書の切り替え記録が不正です。");
    }
    Ok(json!([previous, next]))
}

fn validate_generation_metadata(record: &Value) -> Result<(), &'static str> {
    for key in ["generation_id", "active_revision"] {
        if !record[key]
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        {
            return Err("Invalid dictionary generation identity");
        }
    }
    if !record["commit_sha"]
        .as_str()
        .is_some_and(|commit| release_source::valid_identity(commit, &record["release_tag"]))
        || !matches!(
            record["validation_level"].as_str(),
            Some("schema_only" | "digest_verified")
        )
        || record
            .get("manifest_sha256")
            .is_some_and(|value| !hash(value))
    {
        return Err("Invalid dictionary generation metadata");
    }
    if let Some(version) = record.get("dictionary_version") {
        if !version
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
            || record["dictionary_schema_version"] != 1
            || record["validation_level"] != "digest_verified"
            || !hash(&record["manifest_sha256"])
        {
            return Err("Invalid published dictionary generation identity");
        }
    } else if record.get("dictionary_schema_version").is_some() {
        return Err("Incomplete published dictionary generation identity");
    }
    Ok(())
}

fn validate_generation_files(files: &Value) -> Result<(), &'static str> {
    let files = files
        .as_object()
        .filter(|files| files.len() == DICTIONARY_EXTENSIONS.len())
        .ok_or("Incomplete dictionary generation")?;
    for extension in DICTIONARY_EXTENSIONS {
        let file = files
            .get(extension)
            .ok_or("Incomplete dictionary generation")?;
        if !file["size_bytes"].as_u64().is_some_and(|size| {
            (1..=crate::serialization::json::MAX_JSON_BYTES as u64).contains(&size)
        }) || !hash(&file["sha256"])
        {
            return Err("Invalid dictionary file metadata");
        }
    }
    Ok(())
}

pub(super) fn dictionary_matches_manifest(
    active: &Value,
    manifest: &Value,
) -> Result<Value, &'static str> {
    dictionary_files_match(&active["files"], manifest, "size_bytes").map(Value::Bool)
}

pub(super) fn staged_dictionary_matches_manifest(
    staged: &Value,
    manifest: &Value,
) -> Result<Value, &'static str> {
    use crate::serialization::value::positive_safe_u64;
    if positive_safe_u64(&staged["generationId"]).is_none()
        || staged["validationLevel"] != "digest_verified"
    {
        return Ok(Value::Bool(false));
    }
    dictionary_files_match(&staged["files"], manifest, "sizeBytes").map(Value::Bool)
}

fn dictionary_files_match(
    files: &Value,
    manifest: &Value,
    size_key: &str,
) -> Result<bool, &'static str> {
    let entries = manifest
        .as_array()
        .ok_or("Invalid GameAssets manifest entries")?;
    Ok(DICTIONARY_EXTENSIONS.iter().all(|extension| {
        let path = format!("./assets/dict/{extension}/assets_dict.json");
        entries.iter().any(|entry| {
            entry["kind"] == "asset_dictionary"
                && entry["path"] == path
                && entry["sha256"] == files[*extension]["sha256"]
                && entry["size_bytes"] == files[*extension][size_key]
        })
    }))
}
