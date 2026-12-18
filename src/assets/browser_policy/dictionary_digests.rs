use super::{DICTIONARY_EXTENSIONS, valid_sha256};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DictionaryDigestEntry {
    path: String,
    sha256: String,
}

pub(super) fn dictionary_digests(text: &str) -> Result<Value, &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct List {
        files: Vec<DictionaryDigestEntry>,
    }
    let list: List =
        crate::serialization::json::parse(text).map_err(|_| "invalid_dictionary_digests")?;
    index_dictionary_digests(list.files)
}

pub(super) fn dictionary_digest_entries(entries: &Value) -> Result<Value, &'static str> {
    let entries =
        serde::Deserialize::deserialize(entries).map_err(|_| "invalid_dictionary_digests")?;
    index_dictionary_digests(entries)
}

fn index_dictionary_digests(entries: Vec<DictionaryDigestEntry>) -> Result<Value, &'static str> {
    let mut digests = BTreeMap::new();
    for entry in entries {
        let extension = entry
            .path
            .strip_suffix("/assets_dict.json")
            .filter(|ext| DICTIONARY_EXTENSIONS.contains(ext))
            .ok_or("invalid_dictionary_digest_path")?;
        if !valid_sha256(&entry.sha256)
            || digests.insert(extension.to_owned(), entry.sha256).is_some()
        {
            return Err("invalid_or_duplicate_dictionary_digest");
        }
    }
    if digests.len() != DICTIONARY_EXTENSIONS.len() {
        return Err("incomplete_dictionary_digests");
    }
    Ok(json!(digests))
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn startup_dictionary_digests(
    manifest: &str,
    digest_list: &str,
) -> Result<Value, &'static str> {
    let manifest = crate::assets::game_assets::manifest(manifest)
        .map_err(|_| "invalid_dictionary_manifest")?;
    let digests = dictionary_digests(digest_list)?;
    let mut entries = manifest
        .files
        .iter()
        .filter(|entry| entry.kind == "asset_dictionary");
    if entries.clone().count() != DICTIONARY_EXTENSIONS.len()
        || !entries.all(|entry| {
            entry
                .path
                .split('/')
                .nth(3)
                .is_some_and(|extension| digests[extension] == entry.sha256)
        })
    {
        return Err("dictionary_digests_mismatch");
    }
    Ok(digests)
}
