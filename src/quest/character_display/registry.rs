use super::Selections;
use crate::serialization::valid_sha256;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct ModelRegistry {
    identities: BTreeMap<u32, String>,
    active: BTreeMap<u32, RegisteredModel>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RegisteredModel {
    pub structure_sha256: String,
    pub armatures: BTreeSet<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum RestoreSelection {
    Character(super::Selection),
    Enemy(crate::quest::enemy_display::Selection),
}

impl RegisteredModel {
    pub(in crate::quest) fn matches(&self, fingerprint: &str, armature: &str) -> bool {
        self.structure_sha256 == fingerprint && self.armatures.contains(armature)
    }
}

impl ModelRegistry {
    pub fn register_session(
        &mut self,
        id: u32,
        model: RegisteredModel,
        characters: &Selections,
        enemies: &crate::quest::enemy_display::Selections,
        restore: bool,
        selection: Option<RestoreSelection>,
    ) -> Result<(), String> {
        let mut saved = characters
            .selections
            .iter()
            .filter(|entry| entry.structure_ref == id)
            .map(|entry| {
                (
                    entry.structure_sha256.as_str(),
                    entry.armature_name.as_str(),
                )
            })
            .chain(enemies.model_references(id))
            .peekable();
        if restore {
            if selection.as_ref().is_some_and(|selected| match selected {
                RestoreSelection::Character(entry) => {
                    entry.structure_ref != id || !characters.selections.contains(entry)
                }
                RestoreSelection::Enemy(entry) => {
                    entry.structure_ref != id || !enemies.contains(entry)
                }
            }) {
                return Err("選択した表示設定が更新されました。".into());
            }
            if saved.peek().is_none()
                || saved.any(|(hash, armature)| !model.matches(hash, armature))
            {
                return Err("Saved display selections do not match the resupplied model".into());
            }
        } else if saved.peek().is_some() || self.identities.contains_key(&id) {
            return Err("Display model registration ID is already in use".into());
        }
        self.register(id, model)
    }

    fn register(&mut self, id: u32, model: RegisteredModel) -> Result<(), String> {
        let fingerprint = &model.structure_sha256;
        if !valid_sha256(fingerprint)
            || model.armatures.is_empty()
            || model.armatures.iter().any(String::is_empty)
        {
            return Err("Invalid display model registration".into());
        }
        if self
            .identities
            .get(&id)
            .is_some_and(|previous| previous != fingerprint)
        {
            return Err("Display model registration ID is bound to different content".into());
        }
        self.identities
            .entry(id)
            .or_insert_with(|| fingerprint.to_owned());
        self.active.insert(id, model);
        Ok(())
    }

    pub fn invalidate(&mut self, id: u32) {
        self.active.remove(&id);
    }

    pub fn active(&self) -> &BTreeMap<u32, RegisteredModel> {
        &self.active
    }
}
