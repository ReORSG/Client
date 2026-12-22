use super::dictionary::dictionary_name_key;
use super::import::dictionary_import_plan;
use super::{MAX_SAFE_INTEGER, dictionary, hash, safe_asset};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn valid_relocation_target_snapshots(targets: &Value, snapshots: &Value) -> Value {
    let valid = snapshots.as_object().is_some_and(|snapshots| {
        snapshots.iter().all(|(path, snapshot)| {
            targets
                .as_array()
                .is_some_and(|targets| targets.iter().any(|target| target == path))
                && valid_relocation_target_snapshot(path, snapshot)
        })
    });
    Value::Bool(valid)
}

fn valid_relocation_target_snapshot(path: &str, snapshot: &Value) -> bool {
    use crate::serialization::value::{positive_safe_u64, safe_u64};

    if positive_safe_u64(&snapshot["size_bytes"]).is_none()
        || !relocation_hash_matches(&snapshot["sha256"])
    {
        return false;
    }
    snapshot.get("receipt").is_some_and(|receipt| {
        receipt.is_null()
            || (receipt["schema_version"] == 1
                && receipt["path"] == path
                && receipt["sha256"].is_string()
                && receipt["sha256"] == snapshot["sha256"]
                && receipt["size_bytes"] == snapshot["size_bytes"]
                && positive_safe_u64(&receipt["import_id"]).is_some()
                && positive_safe_u64(&receipt["dictionary_generation_id"]).is_some()
                && safe_u64(&receipt["approved_at"]).is_some()
                && receipt["original_filename"].is_string()
                && receipt
                    .get("candidate_group_sha256")
                    .is_some_and(|group| group.is_null() || relocation_hash_matches(group)))
    })
}

fn relocation_hash_matches(mut value: &Value) -> bool {
    // Legacy recovery used RegExp.test, which stringifies single-element arrays.
    while let Some([only]) = value.as_array().map(Vec::as_slice) {
        value = only;
    }
    hash(value)
}

struct DictionaryDestination<'a> {
    name: Cow<'a, str>,
    group: Option<usize>,
}

fn dictionary_destinations<'a>(
    data: &'a Value,
    groups: &mut BTreeMap<BTreeSet<&'a str>, usize>,
) -> BTreeMap<&'a str, DictionaryDestination<'a>> {
    // Both dictionaries have passed path and group validation before topology is compared.
    let mut destinations = BTreeMap::new();
    for (original, entry) in data.as_object().unwrap() {
        let name = dictionary_name_key(original);
        let path = entry["path"].as_str().unwrap();
        if !path.is_empty() {
            destinations.insert(path, DictionaryDestination { name, group: None });
            continue;
        }
        for group in entry["paths"].as_object().unwrap().values() {
            let paths = group
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap())
                .collect::<BTreeSet<_>>();
            let existing_group = groups.get(&paths).copied();
            let group = existing_group.unwrap_or(groups.len());
            for &path in &paths {
                destinations.insert(
                    path,
                    DictionaryDestination {
                        name: name.clone(),
                        group: Some(group),
                    },
                );
            }
            if existing_group.is_none() {
                groups.insert(paths, group);
            }
        }
    }
    destinations
}

pub(super) fn dictionary_transition(
    previous: &Value,
    next: &Value,
    extension: &str,
) -> Result<Value, &'static str> {
    dictionary(previous, extension)?;
    dictionary(next, extension)?;
    let previous = super::dictionary::expand_dictionary(previous, extension)?;
    let next = super::dictionary::expand_dictionary(next, extension)?;
    let mut groups = BTreeMap::new();
    let previous = dictionary_destinations(&previous, &mut groups);
    let next = dictionary_destinations(&next, &mut groups);
    let mut destinations_by_name = BTreeMap::<&str, Vec<&str>>::new();
    for (&path, destination) in &next {
        destinations_by_name
            .entry(destination.name.as_ref())
            .or_default()
            .push(path);
    }
    let mut retained = Vec::new();
    let mut recheck = Vec::new();
    let mut removed = Vec::new();
    let mut relocated = BTreeMap::new();
    let mut relocation_destinations = BTreeMap::new();
    for (path, old) in &previous {
        match next.get(path) {
            Some(new) if old.name == new.name && old.group == new.group => {
                retained.push(path);
                continue;
            }
            Some(new) => {
                recheck.push(path);
                if old.name != new.name {
                    continue;
                }
            }
            None => removed.push(path),
        }
        if let Some(destinations) = destinations_by_name.get(old.name.as_ref()) {
            relocated.insert(path, old.name.as_ref());
            relocation_destinations
                .entry(old.name.as_ref())
                .or_insert(destinations);
        }
    }
    let added: Vec<_> = next
        .keys()
        .filter(|path| !previous.contains_key(*path))
        .collect();
    Ok(json!({
        "retained":retained,"recheck":recheck,"removed":removed,"added":added,
        "relocated":relocated,"relocation_destinations":relocation_destinations
    }))
}

pub(super) fn dictionary_relocation_evidence(a: &Value) -> Result<Value, &'static str> {
    let receipt = &a[2];
    let path = a[3]
        .as_str()
        .and_then(|path| path.strip_prefix("./assets/"))
        .filter(|path| safe_asset(path))
        .ok_or("Invalid dictionary relocation source")?;
    let id = |key: &str| {
        receipt[key]
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
    };
    if receipt["schema_version"] != 1
        || receipt["path"] != a[3]
        || receipt["size_bytes"] != a[4]
        || receipt["sha256"] != a[5]
        || !hash(&receipt["sha256"])
        || !id("import_id")
        || !id("dictionary_generation_id")
        || receipt["approved_at"]
            .as_u64()
            .is_none_or(|ms| ms > MAX_SAFE_INTEGER)
    {
        return Ok(Value::Null);
    }
    let group = &receipt["candidate_group_sha256"];
    if receipt.get("candidate_group_sha256").is_none() || (!group.is_null() && !hash(group)) {
        return Ok(Value::Null);
    }
    let name = &receipt["original_filename"];
    let old = dictionary_import_plan(&json!([a[0], name, a[4], a[5], group]));
    let Ok(old) = old else { return Ok(Value::Null) };
    if old["status"] != "matched"
        || &old["group"] != group
        || !old["paths"]
            .as_array()
            .is_some_and(|paths| paths.iter().any(|saved| saved == path))
    {
        return Ok(Value::Null);
    }
    let plan = dictionary_import_plan(&json!([a[1], name, a[4], a[5], a[6]]))?;
    Ok(json!({
        "original_filename":name,"sha256":a[5],"size_bytes":a[4],"plan":plan,
        "source_paths":old["paths"],"source_group":group,"import_id":receipt["import_id"]
    }))
}

pub(super) fn relocation_source_matches(receipt: &Value, path: &Value, evidence: &Value) -> bool {
    receipt["schema_version"] == 1
        && receipt["path"] == *path
        && [
            ("import_id", "import_id"),
            ("original_filename", "original_filename"),
            ("candidate_group_sha256", "source_group"),
            ("size_bytes", "size_bytes"),
            ("sha256", "sha256"),
        ]
        .into_iter()
        .all(|(stored, expected)| receipt.get(stored) == evidence.get(expected))
}
