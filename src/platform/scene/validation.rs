use crate::platform::response;
use crate::ui::scene::ParsedTransition;
use scene_logic::transition::{RouteError, RouteEvaluation, RouteStep};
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
pub fn scene_file_references(text: &str, name: &str) -> String {
    response((|| {
        let value = crate::serialization::json::parse_value(text)?;
        let document = scene_logic::document::SceneDocument::from_value(value, Some(name))?;
        Ok(json!(
            document
                .declared_file_references()?
                .into_iter()
                .map(|reference| reference.to_value())
                .collect::<Vec<_>>()
        ))
    })())
}

#[wasm_bindgen]
pub fn resolve_scene_files(text: &str, name: &str, paths: &str, purpose: &str) -> String {
    response((|| {
        let mut value = crate::serialization::json::parse_value(text)?;
        let paths: BTreeMap<String, BTreeMap<String, String>> =
            crate::serialization::json::parse(paths)?;
        scene_logic::document::resolve_scene_asset_references(&mut value, |reference| {
            paths
                .get(reference.name)
                .and_then(|hashes| hashes.get(reference.sha256))
                .cloned()
                .map(Some)
                .ok_or_else(|| format!("Unresolved Scene asset: {}", reference.name))
        })?;
        match purpose {
            "runtime" => serde_json::to_value(crate::ui::scene::Scene::from_resolved_json_value(
                value, name,
            )?)
            .map_err(|error| error.to_string()),
            "critical" => {
                crate::ui::scene::Scene::from_resolved_json_value(value, name).map(|scene| {
                    match crate::ui::view::View::scene_critical_bindings(&scene) {
                        Ok(bindings) => json!({"ok":true,"value":bindings}),
                        Err(error) => json!({"ok":false,"error":error,"code":"SCENE_DATA_INVALID"}),
                    }
                })
            }
            "resources" => crate::ui::scene::Scene::from_resolved_authored_value(value, name)?
                .startup_resource_references()
                .map_err(str::to_owned),
            _ => Err("Invalid Scene projection purpose".into()),
        }
    })())
}

#[wasm_bindgen]
pub fn resolve_transition(text: &str, condition_values: &str) -> String {
    response((|| {
        let value: Value = crate::serialization::json::parse(text)?;
        let conditions: BTreeMap<String, bool> =
            crate::serialization::json::parse(condition_values)?;
        let binding = ParsedTransition::parse(&value)?;
        if binding.binding().is_back() {
            return Ok(json!({"back":true}));
        }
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
    evaluation: Result<RouteEvaluation, String>,
}

#[wasm_bindgen]
impl SceneRouteEvaluation {
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str) -> Self {
        let evaluation = crate::serialization::json::parse(text).and_then(|definition| {
            ParsedTransition::parse(&definition)
                .map(|definition| definition.binding().evaluation())
                .map_err(str::to_owned)
        });
        Self { evaluation }
    }

    pub fn step(&mut self) -> String {
        response(
            self.evaluation
                .as_mut()
                .map(|evaluation| match evaluation.step() {
                    RouteStep::Back => json!({"back":true}),
                    RouteStep::Condition(name) => json!({"condition":name}),
                    RouteStep::Complete(destination) => json!(destination),
                })
                .map_err(|error| error.clone()),
        )
    }

    pub fn submit(&mut self, condition: &str, value: bool) -> bool {
        self.evaluation
            .as_mut()
            .is_ok_and(|evaluation| evaluation.submit_for(condition, value))
    }
}
