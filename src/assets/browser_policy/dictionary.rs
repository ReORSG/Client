mod audio;
mod directory_index;
pub use audio::{AudioDictionary, AudioReferenceKind};
pub(super) use directory_index::expand_dictionary;

pub(super) fn validate_schema(schema: &Value) -> Result<(), &'static str> {
    const DIRECTORY_INDEX_SCHEMA_VERSION: u64 = 2;
    if !schema.is_null() && schema.as_u64() != Some(DIRECTORY_INDEX_SCHEMA_VERSION) {
        return Err("invalid_dictionary_schema");
    }
    Ok(())
}

use super::{
    asset_path_key, hash, import_extension, runtime_dictionary_extension, safe_asset,
    valid_asset_basename, valid_sha256,
};
use scene_logic::asset::{AssetPath, PathUse};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn initial_scene_names(
    text: &str,
    manifest_paths: &Value,
) -> Result<Value, &'static str> {
    use super::distribution::SCENE_DIRECTORY;
    use scene_logic::index::SceneIndexDocument;
    use sha2::{Digest, Sha256};

    let document = SceneIndexDocument::parse(text).map_err(|_| "Invalid initial Scene index")?;
    let index = document
        .verify(|bytes| Sha256::digest(bytes).into())
        .map_err(|_| "Invalid initial Scene index")?;
    let names = index
        .entries()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>();
    if names.is_empty() {
        return Err("Empty initial Scene index");
    }
    let expected: BTreeSet<_> = document
        .paths()
        .map(|(_, path)| path.strip_prefix("./").expect("verified path").to_owned())
        .collect();
    let mut listed = BTreeSet::new();
    for path in manifest_paths
        .as_array()
        .ok_or("Invalid initial Scene manifest")?
    {
        let path = path.as_str().ok_or("Invalid initial Scene manifest path")?;
        if path == "assets/scene/scene_index.json"
            || !path.starts_with(SCENE_DIRECTORY)
            || !path.ends_with(".json")
        {
            continue;
        }
        if !listed.insert(path.to_owned()) {
            return Err("Duplicate initial Scene manifest path");
        }
    }
    if listed != expected {
        return Err("Initial Scene index and manifest list different files");
    }
    Ok(json!(names))
}

pub(super) fn initial_scene_overlay_graph(value: &Value) -> Result<Value, &'static str> {
    use scene_logic::{
        document::{SceneDocument, resolve_overlays},
        transition::SceneName,
    };
    let entries = value.as_object().ok_or("Invalid overlay Scene catalogue")?;
    let mut documents = BTreeMap::new();
    for (name, text) in entries {
        let name = SceneName::new(name).ok_or("Invalid overlay Scene name")?;
        let document =
            SceneDocument::parse(text.as_str().ok_or("Invalid overlay Scene text")?, name)
                .map_err(|_| "Invalid overlay Scene document")?;
        documents.insert(name.as_str(), document);
    }
    for root in documents
        .values()
        .filter(|document| !document.overlays.is_empty())
    {
        if let Err(error) = resolve_overlays(root, |name| {
            documents
                .get(name.as_str())
                .cloned()
                .ok_or("Overlay Scene is not registered".to_owned())
        }) {
            return Ok(json!({"error":error.to_string(),"path":error.path}));
        }
    }
    Ok(Value::Null)
}

pub(super) fn scene_paths(
    method: &str,
    text: &str,
    name: &str,
    include_critical: bool,
) -> Result<Value, &'static str> {
    let scene = crate::ui::scene::Scene::parse(text, name).map_err(|_| "invalid_scene")?;
    let paths = scene.dictionary_asset_paths()?;
    if method == "sceneDictionaryPaths" {
        return Ok(json!(paths));
    }
    let runtime: Vec<_> = paths
        .into_iter()
        .filter_map(|path| {
            let extension = runtime_dictionary_extension(path)?;
            let key = AssetPath::new(path, PathUse::Runtime)
                .ok()
                .map(AssetPath::key);
            Some((path, extension, key))
        })
        .collect();
    if method == "sceneRuntimeDictionaryPaths" {
        return Ok(json!(runtime));
    }
    let critical = if include_critical && !scene.critical.is_empty() {
        // Compatibility only compares assets whose old binding can be resolved.
        crate::ui::view::View::scene_critical_bindings(&scene).ok()
    } else {
        None
    };
    Ok(json!({"paths":runtime,"criticalBindings":critical}))
}

#[test]
fn independent_dictionary_entries_match_the_published_shape() {
    assert_eq!(
        distribution_dictionary(&json!({}), "zip"),
        Err("unsupported_dictionary_extension")
    );
    for extension in ["png", "json"] {
        let name = format!("asset.{extension}");
        let mut entries =
            json!({"directories":["./assets/maps"],"files":{(name):[0]},"hash_groups":{}});
        assert!(distribution_dictionary(&entries, extension).is_ok());
        entries["unknown"] = json!("a".repeat(64));
        assert_eq!(
            distribution_dictionary(&entries, extension),
            Err("invalid_dictionary_object")
        );
    }
}

pub(super) fn dictionary_name_key(name: &str) -> Cow<'_, str> {
    if name.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Cow::Owned(name.to_ascii_lowercase())
    } else {
        Cow::Borrowed(name)
    }
}

fn entry_paths(entry: &Value) -> Result<Vec<&str>, &'static str> {
    let path = entry["path"]
        .as_str()
        .ok_or("Invalid AssetDictionary entry")?;
    let groups = entry["paths"]
        .as_object()
        .ok_or("Invalid AssetDictionary entry")?;
    if entry.get("sha256").is_some_and(|v| !hash(v)) {
        return Err("Invalid AssetDictionary entry");
    }
    Ok(if !path.is_empty() {
        if !groups.is_empty() {
            return Err("Ambiguous AssetDictionary path");
        }
        vec![path]
    } else {
        if groups.is_empty() {
            return Err("Empty AssetDictionary paths");
        }
        let mut allowed = Vec::new();
        for (key, values) in groups {
            if !valid_sha256(key) {
                return Err("Invalid AssetDictionary group");
            }
            for value in values
                .as_array()
                .filter(|a| !a.is_empty())
                .ok_or("Invalid AssetDictionary group")?
            {
                allowed.push(
                    value
                        .as_str()
                        .ok_or("Invalid or duplicate AssetDictionary path")?,
                );
            }
        }
        allowed
    })
}

pub fn dictionary(data: &Value, extension: &str) -> Result<Value, &'static str> {
    let data = expand_dictionary(data, extension)?;
    Ok(json!(dictionary_paths(&data, extension)?))
}

pub(super) fn scene_asset_reference(
    data: &Value,
    extension: &str,
    reference: &Value,
) -> Result<Value, &'static str> {
    let name = reference
        .as_object()
        .filter(|fields| fields.len() == 2)
        .and_then(|fields| fields.get("name"))
        .and_then(Value::as_str)
        .filter(|name| {
            valid_asset_basename(name)
                && name
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(extension))
        })
        .ok_or("invalid_scene_asset_reference")?;
    let sha256 = reference["sha256"]
        .as_str()
        .filter(|hash| valid_sha256(hash))
        .ok_or("invalid_scene_asset_reference")?;
    distribution_dictionary(data, extension)?;
    let expanded = expand_dictionary(data, extension)?;
    let entry = expanded
        .get(dictionary_name_key(name).as_ref())
        .ok_or("dictionary_scene_name_unavailable")?;
    let paths = if let Some(path) = entry["path"].as_str().filter(|path| !path.is_empty()) {
        vec![path]
    } else {
        entry["paths"]
            .get(sha256)
            .and_then(Value::as_array)
            .ok_or("dictionary_scene_hash_unavailable")?
            .iter()
            .filter_map(Value::as_str)
            .collect()
    };
    Ok(json!(
        paths
            .into_iter()
            .map(|path| format!("./assets/{path}"))
            .collect::<Vec<_>>()
    ))
}

pub(super) fn runtime_paths(data: &Value, extension: &str) -> Result<Value, &'static str> {
    let expanded = expand_dictionary(data, extension)?;
    let data = &expanded;
    if extension == "exportjson" {
        let mut dictionary = export_json_dictionary_expanded(data)?;
        let keys = runtime_path_overrides(
            dictionary["paths"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        );
        dictionary["canonicalOverrides"] = keys;
        Ok(dictionary)
    } else {
        let paths = dictionary_paths(data, extension)?;
        let mut result = json!({"paths":paths,"canonicalOverrides":runtime_path_overrides(paths.iter().copied())});
        if matches!(extension, "png" | "jpg") {
            let mut names = BTreeMap::new();
            for (name, entry) in data.as_object().ok_or("invalid_dictionary_object")? {
                let candidates = entry_paths(entry)?;
                if let [path] = candidates.as_slice() {
                    names.insert(dictionary_name_key(name), *path);
                }
            }
            result["uniqueImageNames"] = json!(names);
        }
        Ok(result)
    }
}

pub(crate) fn runtime_path_overrides<'a>(paths: impl IntoIterator<Item = &'a str>) -> Value {
    let overrides: BTreeMap<_, _> = paths
        .into_iter()
        .filter_map(|path| {
            // Only case-folded basenames require a separate key.
            match asset_path_key(path) {
                Cow::Borrowed(_) => None,
                Cow::Owned(key) => Some((path, key)),
            }
        })
        .collect();
    json!(overrides)
}

pub(super) fn distribution_dictionary(
    data: &Value,
    extension: &str,
) -> Result<BTreeSet<String>, &'static str> {
    if !super::release_manifests::dictionary_extension(extension) {
        return Err("unsupported_dictionary_extension");
    }
    let expanded = expand_dictionary(data, extension)?;
    let data = &expanded;
    let entries = data.as_object().ok_or("invalid_dictionary_object")?;
    if entries.values().any(|entry| {
        !entry.as_object().is_some_and(|fields| {
            fields.len() == 2 && fields.contains_key("path") && fields.contains_key("paths")
        })
    }) {
        return Err("unexpected_dictionary_entry_fields");
    }
    if !["css", "html", "js", "json"].contains(&extension) {
        return dictionary_paths(data, extension)
            .map(|paths| paths.into_iter().map(str::to_owned).collect())
            .map_err(distribution_entry_diagnostic);
    }
    let matches_extension = |path: &str| {
        path.rsplit_once('.')
            .is_some_and(|(_, actual)| actual.eq_ignore_ascii_case(extension))
    };
    let mut names = BTreeSet::new();
    let mut destinations = BTreeMap::new();
    for (name, entry) in entries {
        if !valid_asset_basename(name)
            || !matches_extension(name)
            || !names.insert(dictionary_name_key(name))
        {
            return Err("invalid_dictionary_entry");
        }
        for path in entry_paths(entry).map_err(distribution_entry_diagnostic)? {
            if !safe_asset(path)
                || !matches_extension(path)
                || destinations.insert(asset_path_key(path), path).is_some()
            {
                return Err("invalid_or_duplicate_dictionary_path");
            }
        }
    }
    Ok(destinations.into_values().map(str::to_owned).collect())
}

fn distribution_entry_diagnostic(error: &'static str) -> &'static str {
    match error {
        "Invalid AssetDictionary group" => "invalid_dictionary_hash_group",
        "Ambiguous AssetDictionary path" | "Empty AssetDictionary paths" => {
            "invalid_dictionary_path_choice"
        }
        "Invalid or duplicate AssetDictionary path" => "invalid_or_duplicate_dictionary_path",
        _ => "invalid_dictionary_entry",
    }
}

fn dictionary_paths<'a>(
    data: &'a Value,
    extension: &str,
) -> Result<BTreeSet<&'a str>, &'static str> {
    let data = data.as_object().ok_or("Invalid AssetDictionary")?;
    let extension = extension.to_ascii_lowercase();
    let mut names = BTreeSet::new();
    let mut paths = BTreeMap::new();
    for (name, entry) in data {
        if import_extension(name) != Some(extension.as_str())
            || !valid_asset_basename(name)
            || !names.insert(dictionary_name_key(name))
        {
            return Err("Invalid AssetDictionary entry");
        }
        for path in entry_paths(entry)? {
            if !safe_asset(path)
                || import_extension(path) != Some(extension.as_str())
                || paths.insert(asset_path_key(path), path).is_some()
            {
                return Err("Invalid or duplicate AssetDictionary path");
            }
        }
    }
    Ok(paths.into_values().collect())
}

pub fn voice_reference(reference: &str, data: &Value) -> Result<Value, &'static str> {
    audio_reference(reference, data, true)
}

pub(super) fn export_json_dictionary(data: &Value) -> Result<Value, &'static str> {
    let expanded = expand_dictionary(data, "exportjson")?;
    export_json_dictionary_expanded(&expanded)
}

fn export_json_dictionary_expanded(data: &Value) -> Result<Value, &'static str> {
    let paths = dictionary_paths(data, "exportjson")?;
    let mut effects = BTreeMap::new();
    for (name, entry) in data.as_object().ok_or("Invalid AssetDictionary")? {
        let name_key = dictionary_name_key(name);
        let Some(effect) = name_key
            .strip_suffix(".exportjson")
            .filter(|name| name.starts_with("effect_"))
        else {
            continue;
        };
        let destinations: BTreeSet<_> = entry_paths(entry)?.into_iter().collect();
        effects.insert(effect.to_owned(), destinations);
    }
    Ok(json!({"paths":paths,"effects":effects}))
}

pub(super) fn audio_reference(
    reference: &str,
    data: &Value,
    voice: bool,
) -> Result<Value, &'static str> {
    let paths = AudioDictionary::from_value(data)?
        .resolve(reference, AudioReferenceKind::from_voice(voice))?;
    Ok(json!(paths))
}
