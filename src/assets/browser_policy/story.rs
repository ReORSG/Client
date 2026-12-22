use super::dictionary::{dictionary_name_key, distribution_dictionary};
use super::dictionary_revision::dictionary_generation;
use super::release_manifests::stored_dictionary_manifest;
use super::{runtime_dictionary_extension, valid_asset_basename};
use crate::quest::categories::StoryPart;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const STORY_ENTRY_FILENAME: &str = "AdvRedirectPage.html";
pub const STORY_INDEX: u8 = 0;

pub fn supported_story_extension(extension: &str) -> bool {
    matches!(extension, "html" | "json" | "js" | "css")
        || runtime_dictionary_extension(extension) == Some(extension)
}

/// Extract the filename from the confirmed slash-separated relative reference form.
/// The original directory components are never used to construct the storage path.
pub fn relative_story_reference(reference: &str) -> Result<Value, &'static str> {
    if reference.chars().any(char::is_control)
        || reference.contains(['\\', '?', '#', ':', '%'])
        || reference.split('/').any(str::is_empty)
    {
        return Err("unsupported_story_reference");
    }
    let basename = reference.rsplit('/').next().unwrap_or_default();
    if !valid_asset_basename(basename) {
        return Err("invalid_story_asset_name");
    }
    let (_, extension) = basename
        .rsplit_once('.')
        .ok_or("invalid_story_asset_name")?;
    let extension = extension.to_ascii_lowercase();
    if !supported_story_extension(&extension) {
        return Err("unsupported_story_asset_extension");
    }
    if extension == "html" && !basename.eq_ignore_ascii_case(STORY_ENTRY_FILENAME) {
        return Err("unsupported_story_html");
    }
    Ok(serde_json::json!({"basename":basename,"extension":extension}))
}

/// Validated launch parameters stay separate from the HTML dictionary key.
pub struct StoryLaunch {
    sid: u32,
}

impl StoryLaunch {
    pub fn for_episode(
        part: StoryPart,
        incremental_id: u16,
        episode: u8,
        episode_exists: impl FnOnce(StoryPart, u16, u8) -> bool,
    ) -> Option<Self> {
        part.quest_id(incremental_id, episode, episode_exists)
            .map(|sid| Self { sid })
    }

    pub fn sid(&self) -> u32 {
        self.sid
    }

    pub fn for_quest(
        part: StoryPart,
        quest_id: u32,
        episode_exists: impl FnOnce(StoryPart, u16, u8) -> bool,
    ) -> Option<Self> {
        part.episode_from_quest_id(quest_id, episode_exists)?;
        Some(Self { sid: quest_id })
    }

    pub fn logical_reference(&self) -> String {
        format!(
            "{STORY_ENTRY_FILENAME}?sid={}&storyIndex={STORY_INDEX}",
            self.sid
        )
    }

    pub fn resolve_entry<'a>(
        &self,
        index: &'a StoryAssetIndex,
        local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<&'a str, &'static str> {
        index.resolve_verified_path(STORY_ENTRY_FILENAME, local_digest)
    }
}

/// Candidates from one verified dictionary content group. Actual file contents
/// must still be checked before handing them to a viewer.
pub struct StoryAssetGroup {
    pub expected_sha256: Option<String>,
    pub paths: Vec<String>,
}

impl StoryAssetGroup {
    /// The caller supplies digests only for local files verified against the active
    /// dictionary generation, storage revision and the local content record.
    pub fn select_verified_path(
        &self,
        local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<&str, &'static str> {
        select_verified_candidate(self.paths.iter().map(String::as_str), local_digest)
            .map(|(path, _)| path)
    }
}

fn select_verified_candidate<'a>(
    paths: impl Iterator<Item = &'a str>,
    mut local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
) -> Result<(&'a str, [u8; 32]), &'static str> {
    let mut selected: Option<(&str, [u8; 32])> = None;
    for path in paths {
        let Some(digest) = local_digest(path)? else {
            continue;
        };
        if let Some((previous_path, previous_digest)) = selected {
            if digest != previous_digest {
                return Err("ambiguous_story_asset");
            }
            selected = Some((previous_path.min(path), digest));
        } else {
            selected = Some((path, digest));
        }
    }
    selected.ok_or("unavailable_story_asset")
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct StoryAssetRevision {
    pub dictionary_generation: u64,
    pub local_change_revision: u64,
}

/// A reference is usable only while the verified storage view and content are current.
pub struct VerifiedStoryAsset {
    path: String,
    revision: StoryAssetRevision,
    digest: [u8; 32],
}

impl VerifiedStoryAsset {
    pub fn path_if_current(
        &self,
        revision: StoryAssetRevision,
        local_digest: impl FnOnce(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<&str, &'static str> {
        if self.revision != revision || local_digest(&self.path)? != Some(self.digest) {
            return Err("stale_story_asset");
        }
        Ok(&self.path)
    }
}

/// A name index for one extension in the Active dictionary generation.
pub struct StoryAssetIndex {
    generation: Option<u64>,
    entries: BTreeMap<String, Vec<StoryAssetGroup>>,
}

impl StoryAssetIndex {
    pub fn from_active_dictionary(
        bytes: &[u8],
        extension: &str,
        active_record: &str,
        release_manifest: &[u8],
        is_story_path: impl Fn(&str) -> bool,
    ) -> Result<Self, &'static str> {
        if !supported_story_extension(extension) {
            return Err("unsupported_story_asset_extension");
        }
        let active = dictionary_generation(active_record)?;
        let generation = active["generation_id"]
            .as_u64()
            .ok_or("invalid_story_dictionary_generation")?;
        if release_manifest.len() > crate::serialization::json::MAX_JSON_BYTES
            || active["manifest_sha256"] != format!("{:x}", Sha256::digest(release_manifest))
        {
            return Err("story_dictionary_manifest_mismatch");
        }
        let manifest = std::str::from_utf8(release_manifest)
            .map_err(|_| "invalid_dictionary_manifest_utf8")?;
        let auxiliary = stored_dictionary_manifest(manifest, &active)?;
        let entry = if let Some(entry) = active["files"].get(extension) {
            entry
        } else {
            let path = format!("{extension}/assets_dict.json");
            auxiliary
                .as_array()
                .and_then(|files| files.iter().find(|entry| entry["path"] == path))
                .ok_or("unavailable_story_dictionary")?
        };
        if entry["size_bytes"].as_u64() != Some(bytes.len() as u64)
            || entry["sha256"] != format!("{:x}", Sha256::digest(bytes))
        {
            return Err("story_dictionary_file_mismatch");
        }
        let text = std::str::from_utf8(bytes).map_err(|_| "invalid_dictionary_utf8")?;
        let mut index = Self::from_dictionary_with_schema(
            text,
            extension,
            &active["dictionary_schema_version"],
            is_story_path,
        )?;
        index.generation = Some(generation);
        Ok(index)
    }

    /// The trusted caller supplies the confirmed story paths for this source.
    /// A dictionary entry alone does not authorize a path for story use.
    pub fn from_dictionary(
        text: &str,
        extension: &str,
        is_story_path: impl Fn(&str) -> bool,
    ) -> Result<Self, &'static str> {
        Self::from_dictionary_with_schema(text, extension, &Value::Null, is_story_path)
    }

    fn from_dictionary_with_schema(
        text: &str,
        extension: &str,
        schema: &Value,
        is_story_path: impl Fn(&str) -> bool,
    ) -> Result<Self, &'static str> {
        if !supported_story_extension(extension) {
            return Err("unsupported_story_asset_extension");
        }
        let data: Value =
            crate::serialization::json::parse(text).map_err(|_| "invalid_dictionary_json")?;
        super::dictionary::validate_schema(schema)?;
        distribution_dictionary(&data, extension)?;
        let data = super::dictionary::expand_dictionary(&data, extension)?;
        let entries = data.as_object().ok_or("invalid_dictionary_object")?;
        let confirmed_paths = |paths: &[Value]| {
            paths
                .iter()
                .filter_map(Value::as_str)
                .map(|path| format!("./assets/{path}"))
                .filter(|path| is_story_path(path))
                .collect::<Vec<_>>()
        };
        let mut index = BTreeMap::new();
        for (name, entry) in entries {
            if extension == "html" && !name.eq_ignore_ascii_case(STORY_ENTRY_FILENAME) {
                continue;
            }
            let single = entry["path"].as_str().ok_or("invalid_dictionary_entry")?;
            let mut groups = Vec::new();
            if single.is_empty() {
                for (hash, group) in entry["paths"]
                    .as_object()
                    .ok_or("invalid_dictionary_entry")?
                {
                    let paths =
                        confirmed_paths(group.as_array().ok_or("invalid_dictionary_hash_group")?);
                    if !paths.is_empty() {
                        groups.push(StoryAssetGroup {
                            expected_sha256: Some(hash.clone()),
                            paths,
                        });
                    }
                }
            } else {
                let path = format!("./assets/{single}");
                if is_story_path(&path) {
                    groups.push(StoryAssetGroup {
                        expected_sha256: None,
                        paths: vec![path],
                    });
                }
            }
            index.insert(dictionary_name_key(name).into_owned(), groups);
        }
        Ok(Self {
            generation: None,
            entries: index,
        })
    }

    /// Accept only the basename extracted by a confirmed reference parser.
    pub fn resolve(&self, basename: &str) -> Result<&StoryAssetGroup, &'static str> {
        match self.groups_for_basename(basename)? {
            [group] => Ok(group),
            _ => Err("ambiguous_story_asset"),
        }
    }

    /// The saved bytes decide whether candidates can share a reference.
    pub fn resolve_verified_path(
        &self,
        basename: &str,
        local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<&str, &'static str> {
        self.resolve_candidate(basename, local_digest)
            .map(|(path, _)| path)
    }

    pub fn resolve_verified_asset(
        &self,
        basename: &str,
        revision: StoryAssetRevision,
        local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<VerifiedStoryAsset, &'static str> {
        if self.generation != Some(revision.dictionary_generation) {
            return Err("stale_story_dictionary");
        }
        if revision.local_change_revision > crate::serialization::value::MAX_SAFE_INTEGER {
            return Err("invalid_story_storage_revision");
        }
        let (path, digest) = self.resolve_candidate(basename, local_digest)?;
        Ok(VerifiedStoryAsset {
            path: path.to_owned(),
            revision,
            digest,
        })
    }

    pub fn candidate_paths(
        &self,
        basename: &str,
        dictionary_generation: u64,
    ) -> Result<Vec<String>, &'static str> {
        if self.generation != Some(dictionary_generation) {
            return Err("stale_story_dictionary");
        }
        Ok(self
            .groups_for_basename(basename)?
            .iter()
            .flat_map(|group| group.paths.iter().cloned())
            .collect())
    }

    fn resolve_candidate(
        &self,
        basename: &str,
        local_digest: impl FnMut(&str) -> Result<Option<[u8; 32]>, &'static str>,
    ) -> Result<(&str, [u8; 32]), &'static str> {
        let groups = self.groups_for_basename(basename)?;
        select_verified_candidate(
            groups
                .iter()
                .flat_map(|group| group.paths.iter().map(String::as_str)),
            local_digest,
        )
    }

    fn groups_for_basename(&self, basename: &str) -> Result<&[StoryAssetGroup], &'static str> {
        let key = dictionary_name_key(basename);
        if !valid_asset_basename(basename) {
            return Err("invalid_story_asset_name");
        }
        if !key
            .rsplit_once('.')
            .is_some_and(|(_, extension)| supported_story_extension(extension))
        {
            return Err("unsupported_story_asset_extension");
        }
        let groups = self
            .entries
            .get(key.as_ref())
            .ok_or("unregistered_story_asset")?;
        if groups.is_empty() {
            return Err("invalid_story_asset_path");
        }
        Ok(groups)
    }
}
