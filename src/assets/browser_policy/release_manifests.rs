use super::{MAX_SAFE_INTEGER, local_path, valid_sha256};
use crate::serialization::value::positive_safe_u64;
use crate::{assets::game_assets, serialization::json as strict_json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub(super) fn adopted_initial_build_matches(active: &Value, candidate: &Value) -> bool {
    active.is_object()
        && candidate.get("id").and_then(positive_safe_u64).is_some()
        && [
            "id",
            "manifestHash",
            "cacheName",
            "gameAssetsHash",
            "active_revision",
        ]
        .iter()
        .all(|key| active.get(*key) == candidate.get(*key))
        && ["generation_id", "manifest_sha256"]
            .iter()
            .all(|key| active["dictionary"].get(*key) == candidate["dictionary"].get(*key))
}

pub(super) const DICTIONARY_PATHS: [&str; 13] = [
    "css/assets_dict.json",
    "exportjson/assets_dict.json",
    "hca/assets_dict.json",
    "html/assets_dict.json",
    "jpg/assets_dict.json",
    "js/assets_dict.json",
    "json/assets_dict.json",
    "otf/assets_dict.json",
    "plist/assets_dict.json",
    "png/assets_dict.json",
    "ttc/assets_dict.json",
    "ttf/assets_dict.json",
    "usm/assets_dict.json",
];
const SCENE_INDEX_PATH: &str = "assets/scene/scene_index.json";

pub(super) fn valid_initial_dictionary_reference(reference: &Value) -> bool {
    positive_safe_u64(&reference["version"]).is_some()
        && super::hash(&reference["hash"])
        && reference
            .get("generation_id")
            .is_none_or(|value| positive_safe_u64(value).is_some())
}

fn managed_build_path(path: &str) -> bool {
    path.starts_with("assets/") && path != SCENE_INDEX_PATH
}

pub(super) fn dictionary_extension(extension: &str) -> bool {
    DICTIONARY_PATHS.iter().any(|path| {
        path.split_once('/')
            .is_some_and(|(name, _)| name == extension)
    })
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DictionaryFile {
    path: String,
    size_bytes: u64,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DictionaryManifest {
    schema_version: u32,
    dictionary_version: u64,
    dictionary_schema_version: u32,
    source_commit_sha: String,
    files: Vec<DictionaryFile>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BuildManifest {
    schema_version: u32,
    client_version: String,
    client_build_id: u64,
    game_assets_commit_sha: String,
    supported_dictionary_schema_versions: Vec<u32>,
    files: Vec<game_assets::Entry>,
}

fn commit_sha(text: &str) -> bool {
    text.len() == 40
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn dictionary_manifest(text: &str) -> Result<Value, &'static str> {
    let manifest: DictionaryManifest = strict_json::parse(text).map_err(|_| "invalid_json")?;
    if manifest.schema_version != 1
        || manifest.dictionary_schema_version != 2
        || !(1..=MAX_SAFE_INTEGER).contains(&manifest.dictionary_version)
        || !commit_sha(&manifest.source_commit_sha)
    {
        return Err("invalid_dictionary_manifest_identity");
    }
    if manifest.files.len() != DICTIONARY_PATHS.len()
        || manifest
            .files
            .iter()
            .zip(DICTIONARY_PATHS)
            .any(|(file, path)| {
                file.path != path
                    || !(1..=strict_json::MAX_JSON_BYTES as u64).contains(&file.size_bytes)
                    || !valid_sha256(&file.sha256)
            })
    {
        return Err("invalid_dictionary_manifest_entry");
    }
    Ok(json!(manifest))
}

fn file_extension(file: &Value) -> Result<&str, &'static str> {
    file["path"]
        .as_str()
        .and_then(|path| path.strip_suffix("/assets_dict.json"))
        .ok_or("Invalid dictionary file path")
}

pub(super) fn runtime_dictionary_digests(files: &Value) -> Result<Value, &'static str> {
    let mut digests = Vec::new();
    for file in files.as_array().ok_or("Invalid dictionary files")? {
        if super::DICTIONARY_EXTENSIONS.contains(&file_extension(file)?) {
            digests.push(json!({"path":file["path"], "sha256":file["sha256"]}));
        }
    }
    Ok(json!(digests))
}

pub(super) fn dictionary_transfer_size(files: &Value) -> Result<Value, &'static str> {
    let files = files.as_array().ok_or("Invalid dictionary files")?;
    let limit = strict_json::MAX_JSON_BYTES as u64;
    let mut total = Some(0_u64);
    for entry in files {
        let size = entry["size_bytes"]
            .as_u64()
            .ok_or("Invalid dictionary file size")?;
        if size > limit {
            return Ok(json!({"oversized":entry,"limit":limit}));
        }
        // Transfer size = sum of the declared byte sizes, bounded by the JavaScript safe integer.
        total = total
            .and_then(|sum| sum.checked_add(size))
            .filter(|value| *value <= MAX_SAFE_INTEGER);
    }
    Ok(json!({"total":total}))
}

#[test]
fn dictionary_manifest_rejects_files_over_the_parser_limit() {
    let mut manifest = json!({
        "schema_version": 1, "dictionary_version": 1, "dictionary_schema_version": 2,
        "source_commit_sha": "a".repeat(40),
        "files": DICTIONARY_PATHS.map(|path| json!({
            "path": path, "size_bytes": strict_json::MAX_JSON_BYTES, "sha256": "b".repeat(64),
        })),
    });
    assert!(dictionary_manifest(&manifest.to_string()).is_ok());
    manifest["files"][0]["size_bytes"] = json!(strict_json::MAX_JSON_BYTES + 1);
    assert_eq!(
        dictionary_manifest(&manifest.to_string()),
        Err("invalid_dictionary_manifest_entry")
    );
}

pub(super) fn stored_dictionary_manifest(
    text: &str,
    active: &Value,
) -> Result<Value, &'static str> {
    let manifest = distributed_dictionary_manifest(text)?;
    if manifest["dictionary_version"] != active["dictionary_version"]
        || manifest["dictionary_schema_version"] != active["dictionary_schema_version"]
        || manifest["source_commit_sha"] != active["commit_sha"]
    {
        return Err("dictionary_identity_conflict");
    }
    let mut auxiliary = Vec::new();
    for file in manifest["files"]
        .as_array()
        .ok_or("Invalid dictionary files")?
    {
        let extension = file_extension(file)?;
        if super::DICTIONARY_EXTENSIONS.contains(&extension) {
            let entry = &active["files"][extension];
            if entry["size_bytes"] != file["size_bytes"] || entry["sha256"] != file["sha256"] {
                return Err("dictionary_generation_file_mismatch");
            }
        } else {
            auxiliary.push(file.clone());
        }
    }
    Ok(json!(auxiliary))
}

pub(super) fn distributed_dictionary_manifest(text: &str) -> Result<Value, &'static str> {
    let value: Value = strict_json::parse(text).map_err(|_| "invalid_json")?;
    if value["schema_version"] == 2 {
        super::package_manifests::validate(text, true)
    } else {
        dictionary_manifest(text)
    }
}

pub(super) fn distributed_build_manifest(text: &str) -> Result<Value, &'static str> {
    let value: Value = strict_json::parse(text).map_err(|_| "invalid_json")?;
    if value["schema_version"] == 4 {
        super::package_manifests::validate(text, false)
    } else {
        static_manifest(text)
    }
}

pub(super) fn distributed_transport_manifest(text: &str) -> Result<Value, &'static str> {
    let value: Value = strict_json::parse(text).map_err(|_| "invalid_json")?;
    if value["schema_version"] == 4 {
        super::package_manifests::validate_build_transport(text)
    } else {
        static_manifest_transport(text)
    }
}

pub(super) fn distributed_inventory_manifest(text: &str) -> Result<Value, &'static str> {
    let value: Value = strict_json::parse(text).map_err(|_| "invalid_json")?;
    if value["schema_version"] == 4 {
        super::package_manifests::validate_build_inventory(text)
    } else {
        static_manifest_inventory(text)
    }
}

fn build_id(version: &str) -> u64 {
    let digest = Sha256::digest(version.as_bytes());
    // Build ID is the big-endian integer encoded by the first six SHA-256 bytes.
    u64::from_be_bytes([
        0, 0, digest[0], digest[1], digest[2], digest[3], digest[4], digest[5],
    ])
}

pub(super) fn reserved_build_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "static_manifest.json"
            | "asset_dictionary_manifest.json"
            | "config.cfg"
            | "game_assets_manifest.json"
            | "game_assets_source.json"
            | "asset_dictionary_sha256.json"
            | "log"
            | "settings"
    ) || [
        "assets/dict",
        "assets/.versions",
        "game/versions",
        "log",
        "settings",
        "builds",
        "dictionaries",
    ]
    .iter()
    .any(|reserved| {
        lower == *reserved
            || lower
                .strip_prefix(reserved)
                .is_some_and(|suffix| suffix.starts_with('/'))
    })
}

fn program_kind(path: &str) -> Option<&'static str> {
    if path == SCENE_INDEX_PATH {
        return Some("scene_index");
    }
    if managed_build_path(path) {
        return None;
    }
    Some(match path {
        "sw.js" => "service_worker",
        "LICENSE" => "license",
        _ => match path.rsplit('.').next() {
            Some("html") => "html",
            Some("css") => "css",
            Some("js" | "mjs") => "javascript",
            Some("wasm") => "wasm",
            Some("webmanifest") => "web_app_manifest",
            _ => "static_resource",
        },
    })
}

pub(super) fn static_manifest(text: &str) -> Result<Value, &'static str> {
    validate_static_manifest(text, ManifestValidation::Current)
}

pub(super) fn static_manifest_inventory(text: &str) -> Result<Value, &'static str> {
    // An inventory of a committed Build identifies existing files before the new loading Scene was required.
    validate_static_manifest(text, ManifestValidation::Recorded)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ManifestValidation {
    Current,
    Recorded,
    Transport,
}

pub(super) fn static_manifest_transport(text: &str) -> Result<Value, &'static str> {
    validate_static_manifest(text, ManifestValidation::Transport)
}

fn validate_static_manifest(
    text: &str,
    validation: ManifestValidation,
) -> Result<Value, &'static str> {
    let manifest: BuildManifest = strict_json::parse(text).map_err(|_| "invalid_json")?;
    let schemas = &manifest.supported_dictionary_schema_versions;
    if manifest.schema_version != 3
        || manifest.client_version.is_empty()
        || manifest.client_build_id == 0
        || manifest.client_build_id != build_id(&manifest.client_version)
        || !commit_sha(&manifest.game_assets_commit_sha)
        || schemas.is_empty()
        || schemas.contains(&0)
        || schemas.iter().collect::<BTreeSet<_>>().len() != schemas.len()
        || manifest.files.is_empty()
    {
        return Err("invalid_static_manifest_identity");
    }
    let mut previous = "";
    let mut names = BTreeSet::new();
    let mut assets = Vec::new();
    for entry in &manifest.files {
        let path = entry
            .path
            .strip_prefix("./")
            .ok_or("invalid_static_manifest_path")?;
        if !local_path(path)
            || reserved_build_path(path)
            || path
                .split_once('/')
                .is_some_and(|(root, _)| root != "assets" && root.eq_ignore_ascii_case("assets"))
            || path <= previous
            || !names.insert(path.to_ascii_lowercase())
            || entry.size_bytes > MAX_SAFE_INTEGER
            || !valid_sha256(&entry.sha256)
        {
            return Err("invalid_static_manifest_entry");
        }
        previous = path;
        if validation == ManifestValidation::Transport && path.starts_with("assets/") {
            let relative = path
                .strip_prefix("assets/")
                .ok_or("invalid_static_manifest_path")?;
            if crate::assets::character_source::local_collection_path(relative)
                || relative
                    .split('/')
                    .next()
                    .is_some_and(|root| root.eq_ignore_ascii_case("out"))
            {
                return Err("invalid_static_manifest_entry");
            }
        } else if let Some(expected) = program_kind(path) {
            if entry.kind != expected
                || (matches!(
                    expected,
                    "html"
                        | "javascript"
                        | "wasm"
                        | "service_worker"
                        | "scene_index"
                        | "web_app_manifest"
                        | "license"
                ) && entry.size_bytes == 0)
            {
                return Err("invalid_static_manifest_kind");
            }
        } else {
            assets.push(entry);
        }
    }
    let common = [
        "bootstrap/bootstrap.js",
        "bootstrap/index.html",
        "build-state.js",
        "data/bootstrap-install.js",
        "data/bootstrap-quest-recovery.js",
        "index.html",
        "sw.js",
        "manifest.webmanifest",
        "LICENSE",
        "pkg/reorsg_client.js",
        "pkg/reorsg_client_bg.wasm",
    ];
    if common.iter().any(|path| {
        !manifest
            .files
            .iter()
            .any(|entry| entry.path.strip_prefix("./") == Some(*path))
    }) {
        return Err("missing_required_static_manifest_entry");
    }
    if validation == ManifestValidation::Transport {
        // Only the candidate understands its domain-specific kinds and Scene requirements.
        return Ok(json!(manifest));
    }
    if [SCENE_INDEX_PATH, "assets/fallback_assets/character.png"]
        .iter()
        .any(|path| {
            !manifest
                .files
                .iter()
                .any(|entry| entry.path.strip_prefix("./") == Some(*path))
        })
    {
        return Err("missing_required_static_manifest_entry");
    }
    for name in ["title", "scene_downloading", "loading_assets"] {
        if name == "loading_assets" && validation == ManifestValidation::Recorded {
            continue;
        }
        if !manifest.files.iter().any(|entry| {
            entry.kind == "scene_json"
                && scene_logic::index::scene_path_name(&entry.path)
                    .is_some_and(|scene| scene.as_str() == name)
        }) {
            return Err("missing_required_static_manifest_entry");
        }
    }
    let projected = json!({"schema_version":1, "files":assets}).to_string();
    game_assets::manifest(&projected).map_err(|_| "invalid_static_manifest_game_assets")?;
    Ok(json!(manifest))
}

pub(super) fn project_build_metadata(manifest: &Value) -> Result<Value, &'static str> {
    #[derive(serde::Serialize)]
    struct Source<'a> {
        schema_version: u8,
        commit_sha: &'a str,
        release_tag: Option<&'a str>,
    }
    #[derive(serde::Serialize)]
    struct Inventory {
        schema_version: u8,
        files: Vec<Value>,
    }
    let commit_sha = manifest["game_assets_commit_sha"]
        .as_str()
        .ok_or("invalid_static_manifest_identity")?;
    let files = manifest["files"]
        .as_array()
        .ok_or("invalid_static_manifest_identity")?
        .iter()
        .filter(|entry| {
            entry["path"]
                .as_str()
                .and_then(|path| path.strip_prefix("./"))
                .is_some_and(managed_build_path)
        })
        .map(|entry| {
            let mut file = entry.clone();
            if let Some(object) = file.as_object_mut() {
                object.remove("package");
            }
            file
        })
        .collect();
    // Preserve the wrapper field order because the projected inventory is hashed when persisted.
    let source = serde_json::to_string(&Source {
        schema_version: 2,
        commit_sha,
        release_tag: None,
    })
    .map_err(|_| "invalid_static_manifest_identity")?;
    let inventory = serde_json::to_string(&Inventory {
        schema_version: 1,
        files,
    })
    .map_err(|_| "invalid_static_manifest_game_assets")?;
    Ok(json!({"source":source, "inventory":inventory}))
}
