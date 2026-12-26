use super::{MAX_SAFE_INTEGER, hash, local_path, valid_sha256};
use crate::assets::character_source;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const SCENE_DIRECTORY: &str = "assets/scene/";
const INDEX: &str = "assets/scene/scene_index.json";

fn scene_name(path: &str) -> Option<&str> {
    scene_logic::index::scene_relative_name(path.strip_prefix(SCENE_DIRECTORY)?)
        .map(|name| name.as_str())
}

pub(super) fn download_plan(files: &Value, initial: bool) -> Result<Value, &'static str> {
    let files = files.as_array().ok_or("invalid_distribution_files")?;
    let mut total = 0.0;
    // Add declared file sizes in manifest order to match the browser's progress total.
    for file in files {
        total += file[1].as_f64().ok_or("invalid_distribution_file_size")?;
    }
    let order = initial.then(|| initial_scene_order(files, |file| &file[0]));
    Ok(json!({"totalBytes":total,"order":order}))
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn managed_download_plan(
    client: &Value,
    game: &[crate::assets::game_assets::Entry],
) -> Result<Value, &'static str> {
    let client = client.as_array().ok_or("invalid_distribution_files")?;
    let shared: BTreeMap<_, _> = client
        .iter()
        .filter_map(|entry| Some((entry["path"].as_str()?, entry)))
        .collect();
    let mut total = Some(0_u64);
    let mut mismatch = None;
    for (index, entry) in game.iter().enumerate() {
        if let Some(client_entry) = shared.get(entry.path.as_str()) {
            if client_entry["size_bytes"].as_u64() != Some(entry.size_bytes)
                || client_entry["sha256"].as_str() != Some(entry.sha256.as_str())
            {
                mismatch.get_or_insert(index);
            }
        } else {
            // Progress total = sum of sizes for paths absent from the Client manifest.
            total = total
                .and_then(|total| total.checked_add(entry.size_bytes))
                .filter(|total| *total <= MAX_SAFE_INTEGER);
        }
    }
    Ok(json!({"totalBytes": total, "firstMismatch": mismatch}))
}

fn initial_scene_order(files: &[Value], path: impl Fn(&Value) -> &Value) -> Vec<usize> {
    let priority = [
        files.iter().position(|file| path(file) == INDEX),
        files
            .iter()
            .position(|file| path(file).as_str().and_then(scene_name) == Some("scene_downloading")),
        files
            .iter()
            .position(|file| path(file).as_str().and_then(scene_name) == Some("loading_assets")),
    ];
    let remaining = (0..files.len()).filter(|index| !priority.contains(&Some(*index)));
    priority.into_iter().flatten().chain(remaining).collect()
}

pub(super) fn is_optional_scene(path: &str) -> bool {
    scene_name(path)
        .is_some_and(|name| !matches!(name, "title" | "scene_downloading" | "loading_assets"))
}

pub(super) fn scene_inventory(files: &Value, active_build: bool) -> Result<Value, &'static str> {
    let files = files.as_array().ok_or("invalid_distribution_files")?;
    let mut listed = BTreeSet::new();
    let mut scenes = Vec::new();
    let mut repairable = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let path = file[0].as_str().ok_or("invalid_distribution_file_path")?;
        if !path.starts_with(SCENE_DIRECTORY) || !path.ends_with(".json") {
            continue;
        }
        if listed.insert(path) {
            scenes.push(index);
        }
        if (file[1] == "scene" || active_build && file[2] == "scene_json")
            && is_optional_scene(path)
        {
            repairable.push(index);
        }
    }
    Ok(json!({"scenes":scenes,"repairable":repairable}))
}

pub fn manifest(value: &Value) -> Result<Value, &'static str> {
    placement(value, false)
}

pub(super) fn fixed_build_placement(value: &Value) -> Result<Value, &'static str> {
    placement(value, true)
}

pub(super) fn build_staging_plan(
    manifest: &Value,
    fixed_build: bool,
    initial: bool,
) -> Result<Value, &'static str> {
    let mut plan = placement(manifest, fixed_build)?;
    if !plan["invalid_path"].is_null() {
        return Ok(plan);
    }
    let files = manifest["files"].as_array().ok_or("invalid_manifest")?;
    let mut total = 0.0;
    for file in files {
        if file["path"] == "static_manifest.json" {
            return Ok(json!({"invalid_path": file["path"]}));
        }
        // Progress total = sum of the validated file sizes in manifest order.
        total += file["size_bytes"]
            .as_f64()
            .ok_or("invalid_distribution_file_size")?;
    }
    plan["totalBytes"] = json!(total);
    plan["order"] = json!(initial.then(|| initial_scene_order(files, |file| &file["path"])));
    Ok(plan)
}

pub(super) fn static_inventory(
    text: &str,
    version: &Value,
    recorded: bool,
    transport: bool,
) -> Result<Value, &'static str> {
    let mut document: Value = serde_json::from_str(text).map_err(|_| "invalid_json")?;
    let fixed = document["schema_version"] == 3 || document["schema_version"] == 4;
    let identity = if fixed && transport {
        super::release_manifests::distributed_transport_manifest(text)?
    } else if fixed && recorded {
        super::release_manifests::distributed_inventory_manifest(text)?
    } else if fixed {
        super::release_manifests::distributed_build_manifest(text)?
    } else {
        static_manifest_v2(text, &Value::Null)?
    };
    let mut entries = document["files"].take();
    for entry in entries.as_array_mut().ok_or("invalid_manifest")? {
        let path = entry["path"]
            .as_str()
            .and_then(|path| path.strip_prefix("./"))
            .ok_or("invalid_static_manifest_path")?;
        entry["path"] = Value::from(path);
    }
    let mut manifest = json!({"version":version, "files":entries});
    let mut plan = placement(&manifest, fixed).map_err(|_| "invalid_static_inventory_placement")?;
    let planned = plan["files"]
        .as_array_mut()
        .ok_or("invalid_static_inventory_placement")?;
    let entries = manifest["files"].as_array_mut().ok_or("invalid_manifest")?;
    for (entry, placement) in entries.iter_mut().zip(planned) {
        entry["parts"] = placement["parts"].take();
        entry["content_type"] = placement["content_type"].take();
    }
    Ok(json!({
        "files": manifest["files"].take(),
        "buildId": identity["client_build_id"],
        "clientVersion": identity["client_version"],
    }))
}

fn placement(value: &Value, fixed_build: bool) -> Result<Value, &'static str> {
    if !hash(&value["version"]) {
        return Err("invalid_manifest");
    }
    let files = value["files"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("invalid_manifest")?;
    let mut paths = BTreeSet::new();
    let mut plan = Vec::new();
    for entry in files {
        let path = entry["path"].as_str().ok_or("invalid_reference_or_size")?;
        if !local_path(path)
            || !hash(&entry["sha256"])
            || !paths.insert(path)
            || entry["size_bytes"]
                .as_u64()
                .is_none_or(|n| n > MAX_SAFE_INTEGER)
        {
            return Err("invalid_reference_or_size");
        }
        if !fixed_build
            && path.starts_with("assets/")
            && !path.starts_with("assets/scene/")
            && !path.starts_with("assets/fallback_assets/")
        {
            return Ok(json!({"invalid_path":path}));
        }
        if fixed_build && super::release_manifests::reserved_build_path(path) {
            return Ok(json!({"invalid_path":path}));
        }
        let mut parts: Vec<&str> = path.split('/').collect();
        if !path.starts_with("assets/") {
            parts.insert(0, "game");
        }
        let content_type = match path.rsplit('.').next() {
            Some("wasm") => "application/wasm",
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            Some("html") => "text/html; charset=utf-8",
            Some("svg") => "image/svg+xml",
            _ => "application/json",
        };
        plan.push(json!({"parts":parts,"content_type":content_type}));
    }
    Ok(json!({"files":plan}))
}

pub(super) fn static_manifest_v2(
    text: &str,
    active_game_data: &Value,
) -> Result<Value, &'static str> {
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Manifest {
        schema_version: u32,
        client_build_id: u64,
        files: Vec<Entry>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Entry {
        path: String,
        size_bytes: u64,
        sha256: String,
        required_for: String,
    }

    let manifest: Manifest = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
    if manifest.schema_version != 2
        || !(1..=(1 << 48) - 1).contains(&manifest.client_build_id)
        || manifest.files.is_empty()
    {
        return Err("invalid_static_manifest_identity");
    }
    let mut previous = "";
    let mut game_data = Vec::new();
    for entry in &manifest.files {
        let path = entry
            .path
            .strip_prefix("./")
            .ok_or("invalid_static_manifest_path")?;
        if path.split_once('/').is_some_and(|(root, relative)| {
            root.eq_ignore_ascii_case("assets") && character_source::local_collection_path(relative)
        }) {
            return Err("local_character_collection_in_distribution");
        }
        if !local_path(path)
            || path <= previous
            || entry.size_bytes > MAX_SAFE_INTEGER
            || !valid_sha256(&entry.sha256)
            || !matches!(entry.required_for.as_str(), "client" | "scene" | "optional")
        {
            return Err("invalid_static_manifest_entry");
        }
        if matches!(
            path,
            "game_assets_source.json"
                | "game_assets_manifest.json"
                | "asset_dictionary_sha256.json"
        ) {
            game_data
                .push(json!({"path":path,"size_bytes":entry.size_bytes,"sha256":entry.sha256}));
        }
        previous = path;
    }
    let game_data = Value::Array(game_data);
    Ok(json!({"client_build_id":manifest.client_build_id,
        "game_data_changed":!active_game_data.is_null() && active_game_data != &game_data,
        "game_data":game_data}))
}

pub(super) fn shared_distribution_assets(
    client: &Value,
    game: &Value,
) -> Result<Value, &'static str> {
    const MISMATCH: &str = "static_game_assets_manifest_mismatch";
    let client = client.as_array().ok_or(MISMATCH)?;
    let game = game.as_array().ok_or(MISMATCH)?;
    let paths: BTreeMap<_, _> = game
        .iter()
        .filter_map(|entry| Some((entry["path"].as_str()?, entry)))
        .collect();
    let mut scenes: BTreeSet<_> = game
        .iter()
        .filter(|entry| entry["kind"] == "scene_json")
        .filter_map(|entry| entry["path"].as_str())
        .collect();
    for entry in client {
        let path = entry["path"].as_str().ok_or(MISMATCH)?;
        let expected = paths.get(path).ok_or(MISMATCH)?;
        if entry["size_bytes"] != expected["size_bytes"] || entry["sha256"] != expected["sha256"] {
            return Err(MISMATCH);
        }
        if path == "./assets/fallback_assets/character.png" {
            if expected["kind"] != "fallback_asset" {
                return Err(MISMATCH);
            }
        } else if !scenes.remove(path) {
            return Err(MISMATCH);
        }
    }
    if !scenes.is_empty() {
        return Err(MISMATCH);
    }
    Ok(Value::Null)
}
