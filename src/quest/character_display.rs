use super::enemy_display::Orientation;
use crate::serialization::valid_sha256;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

mod registry;

pub use registry::{ModelRegistry, RegisteredModel, RestoreSelection};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub character_id: u32,
    pub orientation: Orientation,
    pub structure_ref: u32,
    pub structure_sha256: String,
    pub armature_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selections {
    schema_version: u32,
    selections: Vec<Selection>,
}

impl Selections {
    pub fn parse(text: &str) -> Result<Self, String> {
        let document: Self = crate::serialization::json::parse(text)?;
        let mut keys = BTreeSet::new();
        if document.schema_version != 2
            || document.selections.iter().any(|entry| {
                entry.character_id == u32::MAX
                    || entry.armature_name.is_empty()
                    || !valid_sha256(&entry.structure_sha256)
                    || !keys.insert((entry.character_id, entry.orientation))
            })
        {
            return Err("Invalid or duplicate character display selection".into());
        }
        Ok(document)
    }

    pub fn replace(
        &mut self,
        selection: Selection,
        sources: &crate::assets::game_assets::Sources,
        models: &BTreeMap<u32, RegisteredModel>,
    ) -> Result<(), String> {
        if selection.armature_name.is_empty()
            || !sources.characters.contains_key(&selection.character_id)
            || !matches_registered_model(&selection, models)
        {
            return Err(
                "Character display selection references an unavailable model or Armature".into(),
            );
        }
        self.remove(selection.character_id, selection.orientation);
        self.selections.push(selection);
        Ok(())
    }

    pub fn remove(&mut self, character_id: u32, orientation: Orientation) {
        self.selections
            .retain(|entry| entry.character_id != character_id || entry.orientation != orientation);
    }

    pub(crate) fn remove_selected(&mut self, selection: &Selection) -> Result<(), String> {
        if !self.selections.contains(selection) {
            return Err("選択した表示設定が更新されました。".into());
        }
        self.remove(selection.character_id, selection.orientation);
        Ok(())
    }

    pub fn resolve(
        &self,
        character_id: u32,
        orientation: Orientation,
        models: &BTreeMap<u32, RegisteredModel>,
    ) -> Option<&Selection> {
        self.selections.iter().find(|entry| {
            entry.character_id == character_id
                && entry.orientation == orientation
                && matches_registered_model(entry, models)
        })
    }
}

fn matches_registered_model(
    selection: &Selection,
    models: &BTreeMap<u32, RegisteredModel>,
) -> bool {
    models
        .get(&selection.structure_ref)
        .is_some_and(|model| model.matches(&selection.structure_sha256, &selection.armature_name))
}
