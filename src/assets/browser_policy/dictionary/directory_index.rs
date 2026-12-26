use super::{dictionary_name_key, safe_asset, valid_asset_basename, valid_sha256};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
struct DirectoryDictionary {
    directories: Vec<String>,
    files: BTreeMap<String, Vec<usize>>,
    hash_groups: BTreeMap<String, BTreeMap<String, Vec<usize>>>,
}

struct FileDirectories {
    original_name: Option<String>,
    candidates: CandidateDirectories,
    hashes: BTreeMap<String, Vec<usize>>,
}

enum CandidateDirectories {
    Single(usize),
    Multiple(Box<[usize]>),
}

impl CandidateDirectories {
    fn as_slice(&self) -> &[usize] {
        match self {
            Self::Single(index) => std::slice::from_ref(index),
            Self::Multiple(indexes) => indexes,
        }
    }
}

enum FileRegistrations {
    Single(FileDirectories),
    Multiple(Vec<FileDirectories>),
}

impl FileRegistrations {
    fn as_slice(&self) -> &[FileDirectories] {
        match self {
            Self::Single(entry) => std::slice::from_ref(entry),
            Self::Multiple(entries) => entries,
        }
    }

    fn append(&mut self, entry: FileDirectories) {
        match self {
            Self::Multiple(entries) => entries.push(entry),
            Self::Single(_) => {
                let Self::Single(first) = std::mem::replace(self, Self::Multiple(Vec::new()))
                else {
                    unreachable!();
                };
                *self = Self::Multiple(vec![first, entry]);
            }
        }
    }
}

/// Retains only dictionary names and directory indices between Scene transitions.
pub struct SceneReferenceIndex {
    extension: String,
    directories: Vec<String>,
    names: BTreeMap<String, FileRegistrations>,
}

impl SceneReferenceIndex {
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn path_entries(&self) -> Value {
        use super::asset_path_key;

        let entries: Vec<_> = self
            .names
            .iter()
            .flat_map(|(key, registrations)| {
                registrations.as_slice().iter().flat_map(move |entry| {
                    let name = entry.original_name.as_deref().unwrap_or(key);
                    entry.candidates.as_slice().iter().map(move |index| {
                        let directory = &self.directories[*index];
                        let path = match directory.strip_prefix("./assets/") {
                            Some(directory) => format!("{directory}/{name}"),
                            None => name.to_owned(),
                        };
                        let key = asset_path_key(&path).into_owned();
                        (key, path)
                    })
                })
            })
            .collect();
        json!(entries)
    }

    pub fn name_content(&self, name: &str) -> (usize, Option<&str>) {
        let Some(entries) = self.names.get(dictionary_name_key(name).as_ref()) else {
            return (0, None);
        };
        let entries = entries.as_slice();
        let count = entries
            .iter()
            .map(|entry| entry.candidates.as_slice().len())
            .sum();
        // A name-only reference is unambiguous if one hash covers every registered path.
        let same_hash = entries
            .iter()
            .find_map(|entry| entry.hashes.first_key_value().map(|(hash, _)| hash))
            .filter(|hash| {
                entries.iter().all(|entry| {
                    entry
                        .hashes
                        .get(*hash)
                        .is_some_and(|paths| paths.len() == entry.candidates.as_slice().len())
                })
            });
        (count, same_hash.map(String::as_str))
    }

    pub fn new(text: &str, extension: &str, schema: Option<u32>) -> Result<Self, &'static str> {
        let value = crate::serialization::json::parse_value(text)
            .map_err(|_| "Invalid AssetDictionary JSON")?;
        super::validate_schema(&json!(schema))?;
        super::distribution_dictionary(&value, extension)?;
        Self::from_validated(value, extension)
    }

    pub(super) fn from_validated(value: Value, extension: &str) -> Result<Self, &'static str> {
        let mut dictionary: DirectoryDictionary =
            serde_json::from_value(value).map_err(|_| "invalid_dictionary_object")?;
        use std::collections::btree_map::Entry;

        let mut names = BTreeMap::<String, FileRegistrations>::new();
        for (name, candidates) in dictionary.files {
            let hashes = dictionary.hash_groups.remove(&name).unwrap_or_default();
            let (key, original_name) = match dictionary_name_key(&name) {
                std::borrow::Cow::Borrowed(_) => (name, None),
                std::borrow::Cow::Owned(key) => (key, Some(name)),
            };
            let candidates = match candidates.as_slice() {
                [index] => CandidateDirectories::Single(*index),
                _ => CandidateDirectories::Multiple(candidates.into_boxed_slice()),
            };
            let entry = FileDirectories {
                original_name,
                candidates,
                hashes,
            };
            match names.entry(key) {
                Entry::Vacant(slot) => {
                    slot.insert(FileRegistrations::Single(entry));
                }
                Entry::Occupied(mut slot) => slot.get_mut().append(entry),
            }
        }
        Ok(Self {
            extension: extension.to_owned(),
            directories: dictionary.directories,
            names,
        })
    }

    pub fn paths(&self, value: &Value) -> Result<Value, &'static str> {
        let (paths, _) = self.selection(value)?;
        Ok(json!(paths))
    }

    pub fn selection(&self, value: &Value) -> Result<(Vec<String>, bool), &'static str> {
        let reference = scene_logic::document::FileReference::parse(value)
            .map_err(|_| "invalid_scene_asset_reference")?;
        if !valid_asset_basename(reference.name)
            || !reference
                .name
                .rsplit_once('.')
                .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(&self.extension))
        {
            return Err("invalid_scene_asset_reference");
        }
        let (key, registrations) = self
            .names
            .get_key_value(dictionary_name_key(reference.name).as_ref())
            .ok_or("dictionary_scene_name_unavailable")?;
        let registrations = registrations.as_slice();
        let single = registrations
            .iter()
            .map(|entry| entry.candidates.as_slice().len())
            .sum::<usize>()
            == 1;
        let mut paths = Vec::new();
        for entry in registrations {
            let candidates = if single {
                Some(entry.candidates.as_slice())
            } else {
                entry.hashes.get(reference.sha256).map(Vec::as_slice)
            };
            if let Some(candidates) = candidates {
                let name = entry.original_name.as_deref().unwrap_or(key);
                paths.extend(
                    candidates
                        .iter()
                        .map(|index| format!("{}/{name}", self.directories[*index])),
                );
            }
        }
        if paths.is_empty() {
            return Err("dictionary_scene_hash_unavailable");
        }
        Ok((paths, !single))
    }
}

fn indexes(value: &Value, count: usize) -> Result<Vec<usize>, &'static str> {
    let indexes = value
        .as_array()
        .filter(|values| !values.is_empty())
        .ok_or("invalid_dictionary_index")?;
    let indexes = indexes
        .iter()
        .map(|value| {
            value
                .as_u64()
                .and_then(|index| usize::try_from(index).ok())
                .filter(|index| *index < count)
                .ok_or("invalid_dictionary_index")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if indexes.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err("invalid_dictionary_index");
    }
    Ok(indexes)
}

pub fn expand_dictionary(data: &Value, extension: &str) -> Result<Value, &'static str> {
    let root = data
        .as_object()
        .filter(|root| root.len() == 3)
        .ok_or("invalid_dictionary_object")?;
    let directories = root
        .get("directories")
        .and_then(Value::as_array)
        .ok_or("invalid_dictionary_directories")?;
    let directories = directories
        .iter()
        .map(|value| {
            let path = value.as_str().ok_or("invalid_dictionary_directories")?;
            if path == "./assets" {
                return Ok("");
            }
            path.strip_prefix("./assets/")
                .filter(|path| safe_asset(path))
                .ok_or("invalid_dictionary_directories")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if directories.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err("invalid_dictionary_directories");
    }
    let files = root
        .get("files")
        .and_then(Value::as_object)
        .ok_or("invalid_dictionary_object")?;
    let hashes = root
        .get("hash_groups")
        .and_then(Value::as_object)
        .ok_or("invalid_dictionary_hash_group")?;
    if hashes.keys().any(|name| !files.contains_key(name)) {
        return Err("invalid_dictionary_hash_group");
    }
    let mut names = BTreeMap::<String, Vec<(&str, Vec<usize>)>>::new();
    for (name, candidates) in files {
        if !valid_asset_basename(name)
            || !name
                .rsplit_once('.')
                .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case(extension))
        {
            return Err("invalid_dictionary_entry");
        }
        names
            .entry(dictionary_name_key(name).into_owned())
            .or_default()
            .push((name, indexes(candidates, directories.len())?));
    }
    let mut result = serde_json::Map::new();
    for (key, registrations) in names {
        let total = registrations
            .iter()
            .map(|(_, paths)| paths.len())
            .sum::<usize>();
        if total > 1 && super::super::paths::IMPORT_FONT_EXTENSIONS.contains(&extension) {
            return Err("duplicate_font_dictionary_name");
        }
        let mut groups = BTreeMap::<String, Vec<String>>::new();
        let mut single = String::new();
        for (name, candidates) in registrations {
            let path = |index: usize| {
                if directories[index].is_empty() {
                    name.to_owned()
                } else {
                    format!("{}/{name}", directories[index])
                }
            };
            if total == 1 && !hashes.contains_key(name) {
                single = path(candidates[0]);
                continue;
            }
            let mapped = hashes
                .get(name)
                .and_then(Value::as_object)
                .filter(|groups| !groups.is_empty())
                .ok_or("invalid_dictionary_hash_group")?;
            let mut seen = BTreeSet::new();
            for (hash, values) in mapped {
                if !valid_sha256(hash) {
                    return Err("invalid_dictionary_hash_group");
                }
                for index in indexes(values, directories.len())? {
                    if candidates.binary_search(&index).is_err() || !seen.insert(index) {
                        return Err("invalid_dictionary_hash_group");
                    }
                    groups.entry(hash.clone()).or_default().push(path(index));
                }
            }
            if seen.len() != candidates.len() {
                return Err("invalid_dictionary_hash_group");
            }
            if total == 1 {
                single = path(candidates[0]);
                groups.clear();
            }
        }
        result.insert(key, json!({"path":single,"paths":groups}));
    }
    Ok(Value::Object(result))
}
