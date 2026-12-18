use super::GameAssetsCore;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct DisplayModelRegistry(crate::quest::character_display::ModelRegistry);

#[wasm_bindgen]
impl DisplayModelRegistry {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_session(
        &mut self,
        id: u32,
        model: &str,
        characters: &str,
        enemies: &str,
        restore: bool,
        selection: Option<String>,
    ) -> String {
        use crate::quest::{character_display, enemy_display};
        crate::platform::response((|| {
            let model = crate::serialization::json::parse(model)?;
            let characters = character_display::Selections::parse(characters)?;
            let enemies = enemy_display::Selections::parse(enemies)?;
            let selection = selection
                .as_deref()
                .map(crate::serialization::json::parse)
                .transpose()?;
            self.0
                .register_session(id, model, &characters, &enemies, restore, selection)?;
            Ok(serde_json::Value::Null)
        })())
    }

    pub fn invalidate(&mut self, id: u32) {
        self.0.invalidate(id);
    }

    pub fn active(&self) -> String {
        serde_json::json!(self.0.active()).to_string()
    }
}

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn update_enemy_display(&self, saved: &str, selection: &str, models: &str) -> String {
        crate::platform::response(self.0.update_enemy_display(saved, selection, models))
    }
    pub fn resolve_enemy_display(&self, saved: &str, key: &str, models: &str) -> String {
        crate::platform::response(self.0.resolve_enemy_display(saved, key, models))
    }
    pub fn remove_enemy_display(&self, saved: &str, key: &str) -> String {
        crate::platform::response(self.0.remove_enemy_display(saved, key))
    }
    pub fn enemy_display_choices(&self) -> String {
        serde_json::json!(self.0.enemy_display_choices()).to_string()
    }
    pub fn update_character_display(
        &self,
        saved: &str,
        selection: &str,
        models: &str,
        remove: bool,
    ) -> String {
        crate::platform::response(
            self.0
                .update_character_display(saved, selection, models, remove),
        )
    }
    pub fn resolve_character_display(&self, saved: &str, key: &str, models: &str) -> String {
        crate::platform::response(self.0.resolve_character_display(saved, key, models))
    }
}
