use serde_json::{Value, json};
use std::collections::BTreeSet;

const SCENE_DIRECTORY: &str = "assets/scene/";
const INDEX: &str = "assets/scene/scene_index.json";
const CONFIG: &str = "runtime_config.json";
const GAME_ASSETS_SOURCE: &str = "game_assets_source.json";

fn distributed_scene_name(path: &str) -> Option<&str> {
    scene_logic::index::scene_relative_name(path.strip_prefix(SCENE_DIRECTORY)?)
        .map(|name| name.as_str())
}

fn failure(kind: &str, path: &str, diagnostic: &str) -> Value {
    json!({"ok":false,"dataType":kind,"path":path,"error":diagnostic})
}

#[derive(Default)]
pub struct StaticSources {
    scene_files: BTreeSet<String>,
    config: Option<Value>,
    scene_index: Option<Value>,
    game_assets_source: Option<Value>,
    title_validated: bool,
}
impl StaticSources {
    pub fn declare_missing_scene(&mut self, path: &str) {
        if distributed_scene_name(path).is_some() {
            self.scene_files.insert(path.to_owned());
            if distributed_scene_name(path) == Some("title") {
                self.title_validated = false;
            }
        } else if path == INDEX {
            self.scene_index = None;
        }
    }
    pub fn insert(&mut self, path: &str, bytes: &[u8]) -> Value {
        match path {
            CONFIG => self.config = None,
            INDEX => self.scene_index = None,
            GAME_ASSETS_SOURCE => self.game_assets_source = None,
            _ => {}
        }
        if distributed_scene_name(path) == Some("title") {
            self.title_validated = false;
        }
        if path.starts_with(SCENE_DIRECTORY) {
            self.scene_files.insert(path.to_owned());
        }
        if !path.ends_with(".json") && !path.ends_with(".webmanifest") {
            return json!({"ok":true});
        }
        let Ok(text) = std::str::from_utf8(bytes) else {
            return failure("static", path, "invalid_json_or_encoding");
        };
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let Ok(value) = crate::serialization::json::parse_value(text) else {
            return failure("static", path, "invalid_json_or_encoding");
        };
        if let Some(name) = distributed_scene_name(path)
            && path != INDEX
        {
            if let Err(error) = crate::ui::scene::Scene::from_json_value(value, name) {
                return failure("scene", path, &error);
            }
            if name == "title" {
                self.title_validated = true;
            }
        } else {
            match path {
                CONFIG => self.config = Some(value),
                INDEX => self.scene_index = Some(value),
                GAME_ASSETS_SOURCE => self.game_assets_source = Some(value),
                _ => {}
            }
        }
        json!({"ok":true})
    }
    pub fn finish(&self) -> Value {
        let Some(config) = self.config.as_ref() else {
            return failure("static", CONFIG, "missing_required_file");
        };
        let Some(index) = self.scene_index.as_ref() else {
            return failure("scene", INDEX, "missing_required_file");
        };
        let invalid_source = match self.game_assets_source.as_ref() {
            Some(value) => super::release_source::validate_source(value).is_err(),
            None => config["game_assets"] == true,
        };
        if invalid_source {
            return failure("static", GAME_ASSETS_SOURCE, "invalid_release_source");
        }
        self.validate_scene_index(config, index)
    }

    fn validate_scene_index(&self, config: &Value, index: &Value) -> Value {
        let Some(scenes) = index["scenes"]
            .as_array()
            .filter(|scenes| scenes.iter().all(|s| s["scene_name"].is_string()))
        else {
            return failure("scene", INDEX, "invalid_scene_index");
        };
        let scene_count = self
            .scene_files
            .iter()
            .filter(|path| path.as_str() != INDEX)
            .count();
        let mut indexed_paths = BTreeSet::new();
        let mut indexed_names = BTreeSet::new();
        if scene_count != scenes.len()
            || scenes.iter().any(|scene| {
                let name = scene["scene_name"].as_str().unwrap_or_default();
                let Some(path) = scene["path"]
                    .as_str()
                    .and_then(|path| path.strip_prefix("./"))
                else {
                    return true;
                };
                distributed_scene_name(path) != Some(name)
                    || !indexed_names.insert(name)
                    || !indexed_paths.insert(path)
                    || !self.scene_files.contains(path)
            })
        {
            return failure("scene", INDEX, "unresolved_scene");
        }
        if config["entry_scene"] != "title" {
            return failure("static", CONFIG, "unresolved_scene");
        }
        if !indexed_names.contains("title") || !self.title_validated {
            let path = scenes
                .iter()
                .find(|scene| scene["scene_name"] == "title")
                .and_then(|scene| scene["path"].as_str())
                .and_then(|path| path.strip_prefix("./"))
                .unwrap_or(INDEX);
            return failure("scene", path, "unresolved_scene");
        }
        json!({"ok":true,"value":index})
    }
}
