use super::character_display::RegisteredModel;
use crate::assets::game_assets::Sources;
use crate::serialization::valid_sha256;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    Left,
    Right,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub quest_id: u32,
    pub enemy_id: u32,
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
    pub(super) fn contains(&self, selection: &Selection) -> bool {
        self.selections.contains(selection)
    }

    pub(super) fn model_references(&self, id: u32) -> impl Iterator<Item = (&str, &str)> {
        self.selections
            .iter()
            .filter(move |entry| entry.structure_ref == id)
            .map(|entry| {
                (
                    entry.structure_sha256.as_str(),
                    entry.armature_name.as_str(),
                )
            })
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        let selections: Self = crate::serialization::json::parse(text)?;
        let mut keys = BTreeSet::new();
        if selections.schema_version != 1
            || selections.selections.iter().any(|selection| {
                selection.armature_name.is_empty()
                    || !valid_sha256(&selection.structure_sha256)
                    || !keys.insert((
                        selection.quest_id,
                        selection.enemy_id,
                        selection.orientation,
                    ))
            })
        {
            return Err("Invalid or duplicate enemy display selection".into());
        }
        Ok(selections)
    }

    pub fn replace(
        &mut self,
        selection: Selection,
        sources: &Sources,
        models: &BTreeMap<u32, RegisteredModel>,
    ) -> Result<(), String> {
        let valid_enemy = sources
            .quest_enemies
            .get(&selection.quest_id)
            .is_some_and(|enemies| enemies.contains_key(&selection.enemy_id.to_string()));
        let valid_model = models.get(&selection.structure_ref).is_some_and(|model| {
            model.matches(&selection.structure_sha256, &selection.armature_name)
        });
        if !valid_enemy || !valid_model || selection.armature_name.is_empty() {
            return Err("敵または表示モデルの参照を確認できません。".into());
        }
        let existing = self.selections.iter_mut().find(|existing| {
            existing.quest_id == selection.quest_id
                && existing.enemy_id == selection.enemy_id
                && existing.orientation == selection.orientation
        });
        if let Some(existing) = existing {
            *existing = selection;
        } else {
            self.selections.push(selection);
        }
        Ok(())
    }

    pub fn resolve<'a>(
        &'a self,
        sources: &Sources,
        models: &BTreeMap<u32, RegisteredModel>,
        quest_id: u32,
        enemy_id: u32,
        orientation: Orientation,
    ) -> Option<&'a Selection> {
        sources
            .quest_enemies
            .get(&quest_id)?
            .get(&enemy_id.to_string())?;
        let selection = self.selections.iter().find(|selection| {
            selection.quest_id == quest_id
                && selection.enemy_id == enemy_id
                && selection.orientation == orientation
        })?;
        models
            .get(&selection.structure_ref)?
            .matches(&selection.structure_sha256, &selection.armature_name)
            .then_some(selection)
    }

    pub fn remove(&mut self, quest_id: u32, enemy_id: u32, orientation: Orientation) {
        self.selections.retain(|entry| {
            (entry.quest_id, entry.enemy_id, entry.orientation) != (quest_id, enemy_id, orientation)
        });
    }

    pub(crate) fn remove_selected(&mut self, selection: &Selection) -> Result<(), String> {
        if !self.contains(selection) {
            return Err("選択した表示設定が更新されました。".into());
        }
        self.remove(
            selection.quest_id,
            selection.enemy_id,
            selection.orientation,
        );
        Ok(())
    }
}
