use super::Catalog;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

impl Catalog {
    pub fn update_enemy_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
    ) -> Result<Value, String> {
        use crate::quest::enemy_display::Selections;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("検証済みのQuestデータがありません。")?;
        let mut saved = Selections::parse(saved)?;
        let selection = crate::serialization::json::parse(selection)?;
        saved.replace(selection, sources, &registered_models(models)?)?;
        serde_json::to_value(saved).map_err(|error| error.to_string())
    }

    pub fn resolve_enemy_display(
        &self,
        saved: &str,
        key: &str,
        models: &str,
    ) -> Result<Value, String> {
        let saved = crate::quest::enemy_display::Selections::parse(saved)?;
        let (quest_id, enemy_id, orientation) = crate::serialization::json::parse(key)?;
        let Some(sources) = &self.candidate else {
            return Ok(Value::Null);
        };
        serde_json::to_value(saved.resolve(
            sources,
            &registered_models(models)?,
            quest_id,
            enemy_id,
            orientation,
        ))
        .map_err(|error| error.to_string())
    }

    pub fn remove_enemy_display(&self, saved: &str, key: &str) -> Result<Value, String> {
        let mut saved = crate::quest::enemy_display::Selections::parse(saved)?;
        if key.trim_start().starts_with('{') {
            saved.remove_selected(&crate::serialization::json::parse(key)?)?;
        } else {
            let (quest_id, enemy_id, orientation) = crate::serialization::json::parse(key)?;
            saved.remove(quest_id, enemy_id, orientation);
        }
        serde_json::to_value(saved).map_err(|error| error.to_string())
    }

    pub fn enemy_display_choices(&self) -> Vec<(u32, u32)> {
        self.candidate
            .iter()
            .flat_map(|sources| &sources.quest_enemies)
            .flat_map(|(&quest, enemies)| {
                let ids: BTreeSet<_> = enemies
                    .keys()
                    .filter_map(|key| crate::serialization::json::canonical_u32(key).ok())
                    .collect();
                ids.into_iter().map(move |enemy| (quest, enemy))
            })
            .collect()
    }

    pub fn update_character_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
        remove: bool,
    ) -> Result<Value, String> {
        use crate::quest::character_display::Selections;
        let mut saved = Selections::parse(saved)?;
        if remove && selection.trim_start().starts_with('{') {
            saved.remove_selected(&crate::serialization::json::parse(selection)?)?;
        } else if remove {
            let (id, orientation) = crate::serialization::json::parse(selection)?;
            saved.remove(id, orientation);
        } else {
            let sources = self
                .candidate
                .as_ref()
                .ok_or("Verified Character data is unavailable")?;
            let selection = crate::serialization::json::parse(selection)?;
            saved.replace(selection, sources, &registered_models(models)?)?;
        }
        serde_json::to_value(saved).map_err(|error| error.to_string())
    }

    pub fn resolve_character_display(
        &self,
        saved: &str,
        key: &str,
        models: &str,
    ) -> Result<Value, String> {
        let saved = crate::quest::character_display::Selections::parse(saved)?;
        let (id, orientation) = crate::serialization::json::parse(key)?;
        if !self
            .candidate
            .as_ref()
            .is_some_and(|sources| sources.characters.contains_key(&id))
        {
            return Ok(Value::Null);
        }
        serde_json::to_value(saved.resolve(id, orientation, &registered_models(models)?))
            .map_err(|error| error.to_string())
    }
}

fn registered_models(
    text: &str,
) -> Result<BTreeMap<u32, crate::quest::character_display::RegisteredModel>, String> {
    let models: BTreeMap<String, crate::quest::character_display::RegisteredModel> =
        crate::serialization::json::parse(text)?;
    models
        .into_iter()
        .map(|(id, names)| crate::serialization::json::canonical_u32(&id).map(|id| (id, names)))
        .collect()
}
