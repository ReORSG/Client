use crate::serialization::json::{canonical_positive_safe_u64, canonical_u32};
use scene_logic::bindings::{BindingError, Handler, InteractiveKind};
use scene_logic::document::SceneDocument;
use scene_logic::transition::SceneName;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const CONTROL_KINDS: [(&str, InteractiveKind); 2] = [
    ("button", InteractiveKind::Button),
    ("toggle button", InteractiveKind::Toggle),
];

pub fn resolve(input: &Value) -> Result<Value, &'static str> {
    let registry = input["registry"]
        .as_object()
        .ok_or("不正なAction対応表です")?;
    let scenes = &input["scenes"];
    let index = input["index"].as_array().ok_or("不正なAction対応表です")?;
    let declarations = input["handlers"].as_object();
    let scopes: BTreeMap<_, _> = declarations
        .into_iter()
        .flatten()
        .map(|(name, handler)| (name.as_str(), scope(&handler["scene"])))
        .collect();
    let handlers = declarations
        .into_iter()
        .flatten()
        .filter_map(|(name, handler)| {
            let (_, kind) = CONTROL_KINDS
                .iter()
                .find(|(kind, _)| handler["kind"] == *kind)?;
            Some((
                name.as_str(),
                Handler {
                    kind: *kind,
                    scenes: scopes[name.as_str()].as_deref(),
                    executable: handler["executable"] == true,
                    same_scene: handler["sameScene"] == true,
                },
            ))
        })
        .collect();
    let mut bindings = Vec::new();
    for (key, entries) in registry {
        let id = canonical_positive_safe_u64(key).ok_or("不正なSceneIDまたはAction対応表です")?;
        let entries = entries
            .as_object()
            .ok_or("不正なSceneIDまたはAction対応表です")?;
        let scene_name = index
            .iter()
            .find(|pair| pair[1].as_u64() == Some(id))
            .and_then(|p| p[0].as_str())
            .ok_or("Action対応表のSceneがありません")?;
        let scene = &scenes[scene_name];
        if scene["scene"] != scene_name {
            return Err("Action対応表のSceneがありません");
        }
        let scene_id = SceneName::new(scene_name).ok_or("Action対応表のSceneがありません")?;
        let actions = entries
            .iter()
            .map(|(name, entry)| {
                if entry.as_object().is_none_or(|e| e.len() != 1) || !entry["action"].is_string() {
                    return Err("Actionの葉はaction文字列だけを指定してください");
                }
                let action = entry["action"].as_str().ok_or("不正なAction対応表です")?;
                Ok((name.as_str(), action))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let document = SceneDocument::from_resolved_value(scene.clone(), Some(scene_name))
            .map_err(|_| "Action対応表のScene定義が不正です")?;
        let controls = document
            .control_index()
            .map_err(|_| "Action対応表のScene定義が不正です")?;
        let resolved = controls
            .actions(scene_id, actions, &handlers)
            .map_err(binding_error)?;
        bindings.extend(resolved.into_iter().map(|(name, (action, control))| {
            let kind = match control.kind {
                InteractiveKind::Button => "button",
                InteractiveKind::Toggle => "toggle button",
            };
            json!([format!("{key}/ui.{kind}.{name}"), action])
        }));
    }
    Ok(json!(bindings))
}

fn scope(value: &Value) -> Option<Vec<SceneName<'_>>> {
    if value.is_null() {
        return None;
    }
    let names = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .chain(value.as_str());
    Some(names.filter_map(SceneName::new).collect())
}

pub(super) fn quest_route_issue(
    scene: &SceneDocument,
    routes: &Value,
) -> Result<Value, &'static str> {
    let controls = scene
        .control_index()
        .map_err(|_| "Invalid Quest selection controls")?;
    let rows = routes.as_object().ok_or("Invalid Quest routes")?;
    let mut fixed = Vec::new();
    // The active GameAssets catalog already checks each ID against its Quest files.
    for (key, id) in rows {
        let Some(sid) = key.strip_prefix("story/") else {
            fixed.push((key.as_str(), id));
            continue;
        };
        if canonical_u32(sid)
            .ok()
            .is_none_or(|sid| id.as_u64() != Some(u64::from(sid)))
        {
            return Ok(json!({"name":key,"reason":"invalid_story_route"}));
        }
        if !matches!(
            controls.external_button(key),
            Err(BindingError::MissingControl(_))
        ) {
            return Ok(json!({"name":key,"reason":"story_route_collision"}));
        }
    }
    match controls.external_mapping(fixed, |id| {
        id.as_u64().is_some_and(|id| u32::try_from(id).is_ok())
    }) {
        Ok(resolved) => {
            for name in resolved.keys() {
                if scene
                    .assets
                    .ui
                    .button
                    .get(*name)
                    .is_some_and(|button| button["transition"]["scene"] == "user/home")
                {
                    return Ok(json!({"name":name,"reason":"transition_conflict"}));
                }
            }
            Ok(Value::Null)
        }
        Err(BindingError::MissingControl(name)) => Ok(json!({"name":name,"reason":"missing"})),
        Err(BindingError::AmbiguousControl(name)) => Ok(json!({"name":name,"reason":"ambiguous"})),
        Err(_) => Err("Invalid Quest route binding"),
    }
}

fn binding_error(error: BindingError<'_>) -> &'static str {
    match error {
        BindingError::WrongScope(_) => "Actionの実行先Sceneと登録先Sceneが一致しません。",
        BindingError::TransitionConflict(_) => "このActionのボタンにはScene遷移を設定できません。",
        _ => "ActionのUI参照・種別・Controllerが未結線です",
    }
}
