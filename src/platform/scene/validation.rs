use crate::platform::response;
use crate::ui::scene::ParsedTransition;
use scene_logic::transition::RouteError;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn online_formation_entry_block(name: &str, connected: bool, online: bool) -> Option<String> {
    crate::ui::scene::online_formation_entry_block(name, connected, online).map(str::to_owned)
}

#[wasm_bindgen]
pub fn select_scene_bgm(registry: &str, requested: Option<String>) -> String {
    response(
        serde_json::from_str(registry)
            .map_err(|_| "Invalid Scene BGM registry")
            .and_then(|registry| crate::ui::scene::select_bgm(&registry, requested.as_deref()))
            .map_err(str::to_owned),
    )
}
#[wasm_bindgen]
pub fn validate_scene(text: &str, name: &str) -> String {
    response(
        crate::ui::scene::Scene::parse(text, name)
            .and_then(|scene| serde_json::to_value(scene).map_err(|e| e.to_string())),
    )
}

#[wasm_bindgen]
pub fn validate_scene_critical_bindings(text: &str, name: &str) -> String {
    response(crate::ui::scene::Scene::parse(text, name).map(|scene| {
        match crate::ui::view::View::scene_critical_bindings(&scene) {
            Ok(bindings) => json!({"ok":true,"value":bindings}),
            Err(error) => json!({"ok":false,"error":error,"code":"SCENE_DATA_INVALID"}),
        }
    }))
}

#[wasm_bindgen]
pub fn resolve_transition(text: &str, condition_values: &str) -> String {
    response((|| {
        let value: Value = crate::serialization::json::parse(text)?;
        let conditions: BTreeMap<String, bool> =
            crate::serialization::json::parse(condition_values)?;
        let binding = ParsedTransition::parse(&value)?;
        match binding
            .binding()
            .resolve(|condition| conditions.get(condition).copied())
        {
            Ok(destination) => Ok(json!(destination.map(|name| name.as_str()))),
            Err(RouteError::UnboundCondition(name)) => Err(format!("unbound condition: {name}")),
            Err(_) => Err("invalid conditional route".into()),
        }
    })())
}

#[wasm_bindgen]
pub struct SceneRouteEvaluation {
    definition: Result<Value, String>,
    conditions: BTreeMap<String, bool>,
    awaiting: Option<String>,
}

#[wasm_bindgen]
impl SceneRouteEvaluation {
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str) -> Self {
        Self {
            definition: crate::serialization::json::parse(text),
            conditions: BTreeMap::new(),
            awaiting: None,
        }
    }

    pub fn step(&mut self) -> String {
        let result = (|| {
            let value = self.definition.as_ref().map_err(String::as_str)?;
            let binding = ParsedTransition::parse(value)?;
            match binding
                .binding()
                .resolve(|name| self.conditions.get(name).copied())
            {
                Ok(destination) => Ok(json!(destination.map(|name| name.as_str()))),
                Err(RouteError::UnboundCondition(name)) => {
                    self.awaiting = Some(name.to_owned());
                    Ok(json!({"condition":name}))
                }
                Err(_) => Err("invalid conditional route"),
            }
        })();
        response(result.map_err(str::to_owned))
    }

    pub fn submit(&mut self, condition: &str, value: bool) -> bool {
        let Some(name) = self.awaiting.take_if(|name| name == condition) else {
            return false;
        };
        self.conditions.insert(name, value);
        true
    }
}
