use super::{
    asset_path_key, dictionary_name_key, dictionary_paths, entry_paths, expand_dictionary,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub struct AudioDictionary {
    paths: Vec<String>,
    paths_by_key: Vec<usize>,
    names: BTreeMap<String, Vec<usize>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AudioReferenceKind {
    Voice,
    Effect,
}

impl AudioReferenceKind {
    pub fn from_voice(voice: bool) -> Self {
        if voice { Self::Voice } else { Self::Effect }
    }
}

impl AudioDictionary {
    pub fn new(text: &str) -> Result<Self, &'static str> {
        Self::new_with_schema(text, None)
    }

    pub fn new_with_schema(text: &str, schema: Option<u32>) -> Result<Self, &'static str> {
        let data =
            crate::serialization::json::parse(text).map_err(|_| "Invalid AssetDictionary JSON")?;
        super::validate_schema(&serde_json::json!(schema))?;
        Self::from_value(&data)
    }

    pub(super) fn from_value(data: &Value) -> Result<Self, &'static str> {
        let expanded = expand_dictionary(data, "hca")?;
        let data = &expanded;
        let paths: Vec<_> = dictionary_paths(data, "hca")?.into_iter().collect();
        let entries = data.as_object().ok_or("Invalid audio dictionary")?;
        let mut names = BTreeMap::new();
        for (name, entry) in entries {
            let indexes = entry_paths(entry)?
                .into_iter()
                .map(|path| {
                    paths
                        .binary_search(&path)
                        .map_err(|_| "Invalid AssetDictionary entry")
                })
                .collect::<Result<Vec<_>, _>>()?;
            names.insert(dictionary_name_key(name).into_owned(), indexes);
        }
        // The original path order controls playback fallback, while direct lookups use normalized keys.
        let mut paths_by_key: Vec<_> = (0..paths.len()).collect();
        paths_by_key.sort_by_cached_key(|&index| asset_path_key(paths[index]));
        Ok(Self {
            paths: paths.into_iter().map(str::to_owned).collect(),
            paths_by_key,
            names,
        })
    }

    pub fn paths(&self) -> &[String] {
        &self.paths
    }

    pub fn resolve(
        &self,
        reference: &str,
        kind: AudioReferenceKind,
    ) -> Result<Vec<String>, &'static str> {
        let voice = kind == AudioReferenceKind::Voice;
        let mut matches = BTreeSet::new();
        if !voice && let Some(path) = reference.strip_prefix("./assets/") {
            let key = asset_path_key(path);
            if let Ok(position) = self
                .paths_by_key
                .binary_search_by(|&index| asset_path_key(&self.paths[index]).cmp(&key))
            {
                matches.insert(self.paths_by_key[position]);
            }
        }
        let name = dictionary_name_key(reference);
        let logical = format!("{name}_hca.hca");
        let prefixed = voice
            .then(|| reference.strip_prefix("voice/"))
            .flatten()
            .map(dictionary_name_key);
        for key in [
            Some(name.as_ref()),
            Some(logical.as_str()),
            prefixed.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(indexes) = self.names.get(key) {
                matches.extend(indexes);
            }
        }
        if matches.is_empty() && voice {
            return Err("Voice reference is missing");
        }
        Ok(matches
            .into_iter()
            .map(|index| format!("./assets/{}", self.paths[index]))
            .collect())
    }
}
