use crate::serialization::json::canonical_positive_safe_u64;
use serde_json::{Value, json};

pub fn resolve(input: &Value) -> Result<Value, &'static str> {
    let registry = input["registry"]
        .as_object()
        .ok_or("不正なAction対応表です")?;
    let scenes = &input["scenes"];
    let index = input["index"].as_array().ok_or("不正なAction対応表です")?;
    let handlers = &input["handlers"];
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
        for (name, entry) in entries {
            if entry.as_object().is_none_or(|e| e.len() != 1) || !entry["action"].is_string() {
                return Err("Actionの葉はaction文字列だけを指定してください");
            }
            let kinds: Vec<_> = ["button", "toggle button"]
                .into_iter()
                .filter(|kind| scene["assets"]["ui"][kind].get(name).is_some())
                .collect();
            let action = entry["action"].as_str().ok_or("不正なAction対応表です")?;
            let handler = &handlers[action];
            if kinds.len() != 1 || handler["kind"] != kinds[0] || handler["executable"] != true {
                return Err("ActionのUI参照・種別・Controllerが未結線です");
            }
            let scope = &handler["scene"];
            if !scope.is_null()
                && scope != scene_name
                && !scope
                    .as_array()
                    .is_some_and(|scenes| scenes.iter().any(|name| name == scene_name))
            {
                return Err("Actionの実行先Sceneと登録先Sceneが一致しません。");
            }
            if handler["sameScene"] == true
                && scene["assets"]["ui"][kinds[0]][name]
                    .get("transition")
                    .is_some()
            {
                return Err("このActionのボタンにはScene遷移を設定できません。");
            }
            bindings.push(json!([format!("{key}/ui.{}.{name}", kinds[0]), action]));
        }
    }
    Ok(json!(bindings))
}
