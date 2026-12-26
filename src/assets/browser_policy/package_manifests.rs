use super::{local_path, release_manifests, valid_sha256};
use release_manifests::ManifestValidation;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const PACKAGE_MAX_SIZE_BYTES: u64 = 20 * 1024 * 1024;
const PACKAGE_MAX_UNCOMPRESSED_SIZE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    path: String,
    compression: String,
    size_bytes: u64,
    uncompressed_size_bytes: u64,
    sha256: String,
}

fn build_group(kind: &str) -> &'static str {
    match kind {
        "ability_csv" | "character_csv" | "formation_csv" | "offline_item_csv" | "skill_csv"
        | "tactics_csv" => "master",
        "quest_json" | "quest_routes_json" => "quest",
        "scene_json" | "scene_index" => "scene",
        "gacha_json" => "gacha",
        "character_quest_display_json" | "skill_quest_display_json" | "display_dictionary" => {
            "display"
        }
        _ => "repository",
    }
}

fn build_package_parts(package: &str) -> Option<(&str, u64)> {
    let (group, suffix) = package
        .strip_prefix("packages/")
        .and_then(|name| name.strip_suffix(".zip"))
        .and_then(|name| name.split_once('_'))?;
    let number: u64 = suffix.parse().ok()?;
    (number > 0 && format!("{number:04}") == suffix).then_some((group, number))
}

pub(super) fn validate(text: &str, dictionary: bool) -> Result<Value, &'static str> {
    validate_manifest(text, dictionary, ManifestValidation::Current)
}

pub(super) fn validate_build_inventory(text: &str) -> Result<Value, &'static str> {
    validate_manifest(text, false, ManifestValidation::Recorded)
}

pub(super) fn validate_build_transport(text: &str) -> Result<Value, &'static str> {
    validate_manifest(text, false, ManifestValidation::Transport)
}

fn validate_manifest(
    text: &str,
    dictionary: bool,
    validation: ManifestValidation,
) -> Result<Value, &'static str> {
    let manifest: Value = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
    if manifest["schema_version"].as_u64() != Some(if dictionary { 2 } else { 4 }) {
        return Err("invalid_package_manifest_schema");
    }
    let mut logical = manifest.clone();
    let packages: Vec<Package> = serde_json::from_value(
        logical
            .as_object_mut()
            .and_then(|object| object.remove("packages"))
            .ok_or("missing_packages")?,
    )
    .map_err(|_| "invalid_package_records")?;
    let mut totals = read_packages(&packages, dictionary)?;
    for file in logical["files"]
        .as_array_mut()
        .ok_or("invalid_package_files")?
    {
        let package = file
            .as_object_mut()
            .and_then(|object| object.remove("package"))
            .ok_or("missing_file_package")?;
        let package = package.as_str().ok_or("invalid_file_package")?;
        let size = file["size_bytes"]
            .as_u64()
            .ok_or("invalid_package_file_size")?;
        if !file_package_matches(file, package, dictionary, validation) {
            return Err("invalid_file_package_assignment");
        }
        if !package.is_empty() {
            let total = totals.get_mut(package).ok_or("unknown_file_package")?;
            *total = Some(
                total
                    .unwrap_or(0)
                    .checked_add(size)
                    .ok_or("package_uncompressed_size_overflow")?,
            );
        }
    }
    for package in &packages {
        if totals.get(package.path.as_str()) != Some(&Some(package.uncompressed_size_bytes)) {
            return Err("package_uncompressed_size_mismatch");
        }
    }
    // The package envelope leaves the logical inventory's identity and kind rules unchanged.
    logical["schema_version"] = (if dictionary { 1 } else { 3 }).into();
    if dictionary {
        release_manifests::dictionary_manifest(&logical.to_string())?;
    } else {
        match validation {
            ManifestValidation::Current => {
                release_manifests::static_manifest(&logical.to_string())?
            }
            ManifestValidation::Recorded => {
                release_manifests::static_manifest_inventory(&logical.to_string())?
            }
            ManifestValidation::Transport => {
                release_manifests::static_manifest_transport(&logical.to_string())?
            }
        };
    }
    Ok(manifest)
}

fn read_packages(
    packages: &[Package],
    dictionary: bool,
) -> Result<BTreeMap<&str, Option<u64>>, &'static str> {
    if packages.is_empty()
        || dictionary && packages.len() != super::release_manifests::DICTIONARY_PATHS.len()
    {
        return Err("invalid_package_count");
    }
    let mut previous = "";
    let mut totals = BTreeMap::new();
    let mut sequences = BTreeMap::<_, BTreeSet<_>>::new();
    for package in packages {
        if !local_path(&package.path)
            || !package.path.starts_with("packages/")
            || package.path.as_str() <= previous
            || package.compression != "zip"
            || !(1..=PACKAGE_MAX_SIZE_BYTES).contains(&package.size_bytes)
            || package.uncompressed_size_bytes > PACKAGE_MAX_UNCOMPRESSED_SIZE_BYTES
            || !valid_sha256(&package.sha256)
        {
            return Err("invalid_package_entry");
        }
        totals.insert(package.path.as_str(), None);
        previous = &package.path;
        if !dictionary {
            let (group, number) =
                build_package_parts(&package.path).ok_or("invalid_build_package_path")?;
            sequences.entry(group).or_default().insert(number);
        }
    }
    if sequences
        .values()
        .any(|numbers| !numbers.iter().copied().eq(1..=numbers.len() as u64))
    {
        return Err("invalid_build_package_sequence");
    }
    Ok(totals)
}

fn file_package_matches(
    file: &Value,
    package: &str,
    dictionary: bool,
    validation: ManifestValidation,
) -> bool {
    let Some(path) = file["path"].as_str() else {
        return false;
    };
    if dictionary {
        return path
            .strip_suffix("/assets_dict.json")
            .is_some_and(|extension| package == format!("packages/{extension}.zip"));
    }
    if path.starts_with("./assets/") {
        return file["kind"].as_str().is_some_and(|kind| {
            build_package_parts(package).is_some_and(|(group, _)| {
                validation == ManifestValidation::Transport || group == build_group(kind)
            })
        });
    }
    package.is_empty() && !path.starts_with("./packages/")
}
