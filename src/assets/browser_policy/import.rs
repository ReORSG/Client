use super::dictionary::dictionary_name_key;
use super::{MAX_SAFE_INTEGER, dictionary, hash, import_extension, valid_asset_basename};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn validate_collection(filename: &Value, text: &Value) -> Result<Value, &'static str> {
    let filename = filename.as_str().ok_or("Invalid collection filename")?;
    let text = text.as_str().ok_or("Invalid collection JSON")?;
    let canonical = super::super::character_source::COLLECTION_FILES
        .into_iter()
        .find(|name| name.eq_ignore_ascii_case(filename));
    if let Some(name) = canonical {
        return super::super::character_source::parse_name_collection(name, text)
            .map_err(|_| "Invalid character name collection");
    }
    let id = title_collection_id(filename).ok_or("Invalid title collection filename")?;
    let value: Value =
        crate::serialization::json::parse(text).map_err(|_| "Invalid collection JSON")?;
    if !value["name"].is_string() {
        return Err("Invalid title collection name");
    }
    Ok(json!(id))
}

fn title_collection_id(filename: &str) -> Option<u64> {
    let (stem, extension) = filename.rsplit_once('.')?;
    if !extension.eq_ignore_ascii_case("json") {
        return None;
    }
    let id = stem.parse::<u64>().ok()?;
    (id <= MAX_SAFE_INTEGER && id.to_string() == stem).then_some(id)
}

pub(super) fn collection_destination(path: &Value) -> Result<Value, &'static str> {
    let filename = path
        .as_str()
        .and_then(|path| path.strip_prefix("memorial/json/collection/"))
        .ok_or("Invalid collection destination")?;
    Ok(json!(
        super::super::character_source::COLLECTION_FILES
            .iter()
            .any(|name| name.eq_ignore_ascii_case(filename))
            || title_collection_id(filename).is_some()
    ))
}

pub(super) fn import_directory_entries(
    entries: &Value,
    eligible_only: bool,
) -> Result<Value, &'static str> {
    let entries = entries
        .as_array()
        .ok_or("Invalid import directory entries")?;
    let mut ordered = BTreeMap::new();
    for (index, entry) in entries.iter().enumerate() {
        let name = entry[0]
            .as_str()
            .filter(|name| !name.is_empty() && !matches!(*name, "." | "..") && !name.contains('/'))
            .ok_or("Invalid import directory entry name")?;
        match entry[1].as_str() {
            Some("file") if eligible_only && import_extension(name).is_none() => continue,
            Some("directory" | "file") => {}
            _ => return Err("Invalid import directory entry kind"),
        }
        if ordered.insert(name, index).is_some() {
            return Err("Duplicate import directory entry");
        }
    }
    Ok(json!(ordered.into_values().collect::<Vec<_>>()))
}

pub(in crate::assets) fn import_candidate(
    name: &Value,
    size: &Value,
) -> Result<Value, &'static str> {
    let name = name.as_str().ok_or("Invalid import filename")?;
    let size = size
        .as_u64()
        .filter(|size| *size <= MAX_SAFE_INTEGER)
        .ok_or("Invalid import file size")?;
    let reason = if size == 0 {
        Some("empty_file")
    } else if import_extension(name).is_none() {
        Some("unsupported_extension")
    } else if !valid_asset_basename(name) {
        Some("invalid_name")
    } else {
        None
    };
    Ok(json!(reason))
}

pub(super) fn resume_source_index(sources: &Value) -> Result<Value, &'static str> {
    let sources = sources.as_array().ok_or("Invalid import sources")?;
    let mut paths = BTreeSet::new();
    let mut name_counts = BTreeMap::new();
    let mut accepted = Vec::new();
    for (index, source) in sources.iter().enumerate() {
        if !import_candidate(&source[0], &source[1])?.is_null() {
            continue;
        }
        let path = source[2].as_str().ok_or("Invalid import source path")?;
        if !paths.insert(path) {
            return Ok(Value::Null);
        }
        // Candidate validation limits both the stem and extension to ASCII.
        let name = source[0]
            .as_str()
            .ok_or("Invalid import filename")?
            .to_ascii_lowercase();
        *name_counts.entry(name.clone()).or_insert(0_usize) += 1;
        accepted.push((index, name));
    }
    let excluded = sources.len() - accepted.len();
    let entries: Vec<_> = accepted
        .into_iter()
        .map(|(index, name)| (index, name_counts[&name] == 1))
        .collect();
    Ok(json!({"entries": entries, "excludedCount": excluded}))
}

pub(super) fn inspect_candidates(sources: &Value) -> Result<Value, &'static str> {
    let sources = sources.as_array().ok_or("Invalid import sources")?;
    Ok(Value::Array(
        sources
            .iter()
            .map(|source| match import_candidate(&source[0], &source[1]) {
                Ok(reason) => json!({"ok": true, "value": reason}),
                Err(error) => json!({"ok": false, "error": error}),
            })
            .collect(),
    ))
}

pub(super) fn import_relative_order(paths: &Value) -> Result<Value, &'static str> {
    let paths = paths.as_array().ok_or("Invalid folder selection")?;
    let paths = paths
        .iter()
        .map(|value| {
            let path = value.as_str().ok_or("Invalid folder path")?;
            if path.split('/').any(|part| matches!(part, "" | "." | ".."))
                || path.chars().any(|c| c.is_control() || c == '\\')
            {
                return Err("Invalid folder path");
            }
            Ok(path)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut order: Vec<_> = (0..paths.len()).collect();
    order.sort_unstable_by(|&a, &b| paths[a].split('/').cmp(paths[b].split('/')));
    Ok(json!(order))
}

pub(super) fn dictionary_import_plan(arguments: &Value) -> Result<Value, &'static str> {
    let reason = import_candidate(&arguments[1], &arguments[2])?;
    if !reason.is_null() {
        return Ok(json!({"status": "invalid", "reason": reason}));
    }
    let text = arguments[0]
        .as_str()
        .ok_or("Invalid AssetDictionary text")?;
    let extension = arguments[1]
        .as_str()
        .and_then(import_extension)
        .ok_or("Invalid asset extension")?;
    DictionaryImportIndex::new_with_schema(text, extension, &arguments[5])?.plan(
        &arguments[1],
        &arguments[2],
        &arguments[3],
        &arguments[4],
    )
}

enum ImportMatch<'a> {
    Invalid(Value),
    Unmatched,
    Direct(&'a str),
    Grouped(&'a Value),
}

impl ImportMatch<'_> {
    fn preflight(self) -> Value {
        match self {
            Self::Invalid(reason) => json!({"status": "invalid", "reason": reason}),
            Self::Unmatched => json!({"status": "unmatched"}),
            Self::Direct(path) => json!({"status": "matched", "paths": [path]}),
            Self::Grouped(_) => json!({"status": "hash_required"}),
        }
    }
}

pub struct DictionaryImportIndex {
    extension: String,
    entries: BTreeMap<String, Value>,
}

impl DictionaryImportIndex {
    pub fn new(text: &str, extension: &str) -> Result<Self, &'static str> {
        Self::new_with_schema(text, extension, &Value::Null)
    }

    pub fn new_with_schema(
        text: &str,
        extension: &str,
        schema: &Value,
    ) -> Result<Self, &'static str> {
        let data: Value =
            crate::serialization::json::parse(text).map_err(|_| "Invalid AssetDictionary JSON")?;
        super::dictionary::validate_schema(schema)?;
        if extension == "html" {
            super::dictionary::distribution_dictionary(&data, extension)?;
        } else {
            dictionary(&data, extension)?;
        }
        let Value::Object(data) = super::dictionary::expand_dictionary(&data, extension)? else {
            return Err("Invalid AssetDictionary");
        };
        let entries = data
            .into_iter()
            .map(|(mut key, entry)| {
                key.make_ascii_lowercase();
                (key, entry)
            })
            .collect();
        Ok(Self {
            extension: extension.to_ascii_lowercase(),
            entries,
        })
    }

    pub fn preflight(&self, name: &Value, size: &Value) -> Result<Value, &'static str> {
        self.find_candidate(name, size).map(ImportMatch::preflight)
    }

    #[cfg(target_arch = "wasm32")]
    pub fn candidate_paths(&self, name: &Value, size: &Value) -> Result<Value, &'static str> {
        let paths = match self.find_candidate(name, size)? {
            ImportMatch::Direct(path) => vec![super::asset_path_key(path)],
            ImportMatch::Grouped(groups) => groups
                .as_object()
                .ok_or("Invalid AssetDictionary candidate groups")?
                .values()
                .filter_map(Value::as_array)
                .flatten()
                .filter_map(Value::as_str)
                .map(super::asset_path_key)
                .collect(),
            _ => Vec::new(),
        };
        Ok(json!(paths))
    }

    fn find_candidate(&self, name: &Value, size: &Value) -> Result<ImportMatch<'_>, &'static str> {
        let reason = import_candidate(name, size)?;
        if !reason.is_null() {
            return Ok(ImportMatch::Invalid(reason));
        }
        let name = name.as_str().ok_or("Invalid asset import name")?;
        if import_extension(name) != Some(self.extension.as_str()) {
            return Err("Invalid asset extension for dictionary");
        }
        let Some(entry) = self.entries.get(dictionary_name_key(name).as_ref()) else {
            return Ok(ImportMatch::Unmatched);
        };
        if let Some(path) = entry["path"].as_str().filter(|path| !path.is_empty()) {
            return Ok(ImportMatch::Direct(path));
        }
        Ok(ImportMatch::Grouped(&entry["paths"]))
    }

    pub fn plan(
        &self,
        name: &Value,
        size: &Value,
        digest: &Value,
        _group: &Value,
    ) -> Result<Value, &'static str> {
        let candidate = self.find_candidate(name, size)?;
        if matches!(candidate, ImportMatch::Invalid(_)) {
            return Ok(candidate.preflight());
        }
        let content_hash = digest
            .as_str()
            .filter(|_| hash(digest))
            .ok_or("Invalid imported asset hash")?;
        let ImportMatch::Grouped(groups) = candidate else {
            return Ok(candidate.preflight());
        };
        let Some(paths) = groups.get(content_hash) else {
            return Ok(json!({"status": "hash_mismatch"}));
        };
        Ok(json!({"status": "matched", "paths": paths, "group": content_hash}))
    }
}
