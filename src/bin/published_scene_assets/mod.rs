use reorsg_client::assets::browser_policy::{dispatch, runtime_dictionary_extension};
use reorsg_client::{
    serialization,
    ui::{runtime::Runtime, scene::Scene, view::View},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, path::Path};

const EXTENSIONS: [&str; 6] = ["exportjson", "hca", "jpg", "plist", "png", "usm"];
const AUXILIARY_EXTENSIONS: [&str; 4] = ["css", "html", "js", "json"];
const SCENE_INDEX: &str = "./assets/scene/scene_index.json";

pub(crate) fn scene_name(path: &str) -> Option<&str> {
    path.strip_prefix("./assets/scene/")?.strip_suffix(".json")
}

fn verify_scene_index(build: &Path, entries: &[Value]) -> Result<Runtime, String> {
    let index_entry = entries
        .iter()
        .find(|entry| entry["path"] == SCENE_INDEX && entry["kind"] == "scene_index")
        .ok_or_else(|| format!("{SCENE_INDEX}: scene_index_missing"))?;
    let bytes = verified_file(build, index_entry)?;
    let text = std::str::from_utf8(&bytes).map_err(|error| format!("{SCENE_INDEX}: {error}"))?;
    let index: Value =
        serialization::json::parse(text).map_err(|error| format!("{SCENE_INDEX}: {error}"))?;
    let mut runtime = Runtime::default();
    runtime
        .call("setIndex", &json!([&index]))
        .map_err(|error| format!("{SCENE_INDEX}: {error}"))?;

    let published: BTreeSet<_> = entries
        .iter()
        .filter(|entry| entry["kind"] == "scene_json")
        .filter_map(|entry| entry["path"].as_str().and_then(scene_name))
        .collect();
    let indexed: BTreeSet<_> = index["scenes"]
        .as_array()
        .ok_or("Invalid Scene index")?
        .iter()
        .filter_map(|entry| entry["scene_name"].as_str())
        .collect();
    if published != indexed {
        return Err(format!("{SCENE_INDEX}: scene_index_manifest_mismatch"));
    }

    let missing = missing_feature_scenes(&published, |feature| {
        entries.iter().any(|entry| entry["kind"] == feature)
    });
    if !missing.is_empty() {
        return Err(missing.join("\n"));
    }
    Ok(runtime)
}

pub(crate) fn missing_feature_scenes(
    published: &BTreeSet<&str>,
    includes_feature: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut missing = Vec::new();
    if includes_feature("gacha_json") || includes_feature("quest_json") {
        for name in ["home", "unit_enhance"] {
            if !published.contains(name) {
                missing.push(format!(
                    "./assets/scene/{name}.json: offline_required_scene_missing"
                ));
            }
        }
    }
    for (feature, required) in [
        ("gacha_json", &["gacha", "unit_hub", "unit_list"][..]),
        (
            "quest_json",
            &[
                "unit_hub",
                "edit_quest_formation",
                "quest_select",
                "loading",
                "quest_battle",
                "result_quest",
            ][..],
        ),
    ] {
        if includes_feature(feature) {
            for name in required {
                if !published.contains(name) {
                    missing.push(format!(
                        "./assets/scene/{name}.json: {feature}_required_scene_missing"
                    ));
                }
            }
        }
    }
    missing
}

fn verified_file(root: &Path, entry: &Value) -> Result<Vec<u8>, String> {
    let path = entry["path"].as_str().ok_or("Invalid manifest path")?;
    let source = root.join(path.strip_prefix("./").unwrap_or(path));
    let expected_size = entry["size_bytes"]
        .as_u64()
        .ok_or("Invalid manifest size")?;
    if fs::metadata(&source)
        .map_err(|error| format!("{path}: {error}"))?
        .len()
        != expected_size
    {
        return Err(format!("{path}: publication_integrity_mismatch"));
    }
    let bytes = fs::read(source).map_err(|error| format!("{path}: {error}"))?;
    if bytes.len() as u64 != expected_size
        || entry["sha256"].as_str() != Some(&format!("{:x}", Sha256::digest(&bytes)))
    {
        return Err(format!("{path}: publication_integrity_mismatch"));
    }
    Ok(bytes)
}

fn asset_key(path: &str) -> Result<String, String> {
    dispatch("assetPathKey", &json!([path]))?
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Invalid asset path key".to_owned())
}

fn dictionary_paths(root: &Path) -> Result<BTreeSet<String>, String> {
    let mut paths = BTreeSet::new();
    for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
        let path = root.join(extension).join("assets_dict.json");
        let text =
            fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        let entries = dispatch("dictionaryReleaseText", &json!([text, extension]))
            .map_err(|error| format!("{}: {error}", path.display()))?;
        for entry in entries.as_array().ok_or("Invalid dictionary path result")? {
            paths.insert(asset_key(entry.as_str().ok_or("Invalid dictionary path")?)?);
        }
    }
    Ok(paths)
}

pub(crate) fn gacha_button_issues(scene: &Scene) -> Vec<String> {
    reorsg_client::assets::gacha_source::button_names()
        .filter_map(|button| match scene.assets.ui.button.get(button) {
            Some(entry) if entry.get("transition").is_some() => {
                Some(format!("gacha_button_transition: ui.button.{button}"))
            }
            Some(_) => None,
            None => {
                let found = if scene.assets.ui.image.contains_key(button) {
                    format!(" (found under ui.image.{button})")
                } else if let Some(name) = scene
                    .assets
                    .ui
                    .button
                    .keys()
                    .find(|name| name.eq_ignore_ascii_case(button))
                {
                    format!(" (case mismatch: ui.button.{name})")
                } else {
                    String::new()
                };
                Some(format!("gacha_button_missing: ui.button.{button}{found}"))
            }
        })
        .collect()
}

fn invalid_toggle_event(toggle: &Value, reference: &str) -> Option<String> {
    for (index, event) in toggle["events"].as_array()?.iter().enumerate() {
        let path = format!("{reference}.events[{index}]");
        match event["type"].as_str() {
            Some("show") if event["asset"]["group"] == "toggle button" => {
                if let Some(error) = invalid_toggle_event(&event["asset"]["data"], &path) {
                    return Some(error);
                }
            }
            Some("show" | "hide" | "show_scroll_group" | "show_existing") => {}
            kind => return Some(format!("{path}: unsupported type {}", json!(kind))),
        }
    }
    None
}

pub(crate) fn verify(build: &Path, manifest: &Value, dictionary: &Path) -> Result<(), String> {
    let dictionary_manifest = dictionary.join("asset_dictionary_manifest.json");
    if dictionary_manifest.is_file() {
        let text = fs::read_to_string(dictionary_manifest).map_err(|error| error.to_string())?;
        let dictionary_manifest = dispatch("distributedDictionaryManifest", &json!([text]))?;
        if !manifest["supported_dictionary_schema_versions"]
            .as_array()
            .is_some_and(|schemas| {
                schemas.contains(&dictionary_manifest["dictionary_schema_version"])
            })
        {
            return Err("dictionary_schema_unsupported".to_owned());
        }
        for item in dictionary_manifest["files"]
            .as_array()
            .ok_or("Invalid dictionary manifest")?
        {
            verified_file(dictionary, item)?;
        }
    }
    let paths = dictionary_paths(dictionary)?;
    let entries = manifest["files"]
        .as_array()
        .ok_or("Invalid Build manifest")?;
    let runtime = verify_scene_index(build, entries)?;
    // The shipped Client currently registers no named transition conditions.
    let conditions = BTreeSet::new();
    for item in entries {
        let path = item["path"].as_str().ok_or("Invalid Build path")?;
        if let Some(relative) = path.strip_prefix("./assets/")
            && asset_key(relative).is_ok_and(|key| paths.contains(&key))
        {
            return Err(format!("{path}: dictionary_managed_path_conflict"));
        }
        if item["kind"] != "scene_json" {
            continue;
        }
        let name = scene_name(path).ok_or("Invalid Scene path")?;
        let text = String::from_utf8(verified_file(build, item)?)
            .map_err(|error| format!("{path}: {error}"))?;
        let scene = Scene::parse(&text, name).map_err(|error| format!("{path}: {error}"))?;
        if name == "gacha" {
            let issues = gacha_button_issues(&scene);
            if !issues.is_empty() {
                return Err(format!("{path}: {}", issues.join(", ")));
            }
        }
        let definition =
            serde_json::to_value(&scene).map_err(|error| format!("{path}: {error}"))?;
        View::validate_definition(&definition).map_err(|error| {
            let detail = (error == "Invalid toggle event")
                .then(|| {
                    scene.assets.ui.toggle.iter().find_map(|(name, toggle)| {
                        invalid_toggle_event(toggle, &format!("ui.toggle button.{name}"))
                    })
                })
                .flatten();
            format!(
                "{path}: scene_definition_error: {}",
                detail.as_deref().unwrap_or(error)
            )
        })?;
        let issue = runtime
            .transition_issue(&scene, Some(&conditions))
            .map_err(|error| format!("{path}: {error}"))?;
        if !issue.is_null() {
            let diagnostic = if issue["missingCondition"] == true {
                "scene_transition_condition_missing"
            } else {
                "scene_transition_target_missing"
            };
            return Err(format!("{path}: {diagnostic}: {issue}"));
        }
        let references = scene
            .dictionary_asset_paths()
            .map_err(|error| format!("{path}: {error}"))?;
        for reference in references {
            if runtime_dictionary_extension(reference).is_some()
                && !reference
                    .strip_prefix("./assets/")
                    .and_then(|path| asset_key(path).ok())
                    .is_some_and(|key| paths.contains(&key))
            {
                return Err(format!(
                    "{path}: dictionary_scene_path_unavailable: {reference}"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publication_checks_scene_paths_without_reading_user_asset_bytes() {
        let root = std::env::temp_dir().join(format!("reorsg-publication-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let scene_root = root.join("assets/scene");
        fs::create_dir_all(&scene_root).unwrap();
        let scene = json!({"version":2,"scene":"title","assets":{
            "bgm":{},"se":{},"background":{"main":{"file":"./assets/ui/title.png"}},"animation":{},
            "ui":{"image":{},"button":{},"toggle button":{},"window":{}}
        },"asset_order":[],"critical":["background.main"],"prefetch":[]})
        .to_string();
        let scene_path = scene_root.join("title.json");
        fs::write(&scene_path, &scene).unwrap();
        let mut gacha: Value = serde_json::from_str(&scene).unwrap();
        gacha["scene"] = json!("gacha");
        gacha["assets"]["ui"]["button"] = json!({"rare_gacha_1":{},"rare_gacha_10":{}});
        gacha["assets"]["ui"]["image"] = json!({"normal_gacha":{}});
        gacha["asset_order"] = json!([
            "ui.button.rare_gacha_1",
            "ui.button.rare_gacha_10",
            "ui.image.normal_gacha"
        ]);
        let gacha = Scene::parse(&gacha.to_string(), "gacha").unwrap();
        assert_eq!(
            gacha_button_issues(&gacha),
            ["gacha_button_missing: ui.button.normal_gacha (found under ui.image.normal_gacha)"]
        );
        let unsupported = json!({"events":[{"type":"unsupported"}]});
        assert_eq!(
            invalid_toggle_event(&unsupported, "ui.toggle button.tab"),
            Some("ui.toggle button.tab.events[0]: unsupported type \"unsupported\"".into())
        );
        let index =
            json!({"scenes":[{"scene_name":"title","scene_id":0xaaf232064610_u64}]}).to_string();
        let index_path = scene_root.join("scene_index.json");
        fs::write(&index_path, &index).unwrap();
        let index_entry = |text: &str| {
            json!({"path":SCENE_INDEX,"kind":"scene_index",
            "size_bytes":text.len(),"sha256":format!("{:x}", Sha256::digest(text.as_bytes()))})
        };
        let manifest = json!({"files":[index_entry(&index),{"path":"./assets/scene/title.json",
            "kind":"scene_json","size_bytes":scene.len(),
            "sha256":format!("{:x}", Sha256::digest(scene.as_bytes()))}]});
        for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
            let directory = root.join(extension);
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("assets_dict.json"), "{}").unwrap();
        }
        let missing = verify(&root, &manifest, &root);
        fs::write(
            root.join("png/assets_dict.json"),
            r#"{"title.png":{"path":"ui/title.png","paths":{}}}"#,
        )
        .unwrap();
        let available = verify(&root, &manifest, &root);
        let mut with_managed_json = manifest.clone();
        with_managed_json["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":"./assets/custom/options.json","kind":"repository_data"}));
        let auxiliary_dictionary = root.join("json/assets_dict.json");
        fs::write(
            &auxiliary_dictionary,
            r#"{"options.json":{"path":"custom/options.json","paths":{}}}"#,
        )
        .unwrap();
        let collision = verify(&root, &with_managed_json, &root);
        fs::write(auxiliary_dictionary, "{}").unwrap();
        let mut with_events: Value = serde_json::from_str(&scene).unwrap();
        let shown = |name, layer| {
            json!({"type":"show","asset":{"group":"image","name":name,
                "layer":layer,"critical":false,"prefetch":false,
                "data":{"px":1,"py":2,"sx":2,"sy":3,"rotate":0,"file":"./assets/ui/title.png"}
            }})
        };
        with_events["asset_order"] = json!(["ui.toggle button.details"]);
        with_events["assets"]["ui"]["toggle button"]["details"] = json!({
            "px":0,"py":0,"sx":1,"sy":1,"rotate":0,"default":"off",
            "events":[shown("first",0),shown("second",2)]
        });
        let check_events = |value: &Value| {
            let text = value.to_string();
            fs::write(&scene_path, &text).unwrap();
            let mut altered = manifest.clone();
            altered["files"][1]["size_bytes"] = json!(text.len());
            altered["files"][1]["sha256"] = json!(format!("{:x}", Sha256::digest(text.as_bytes())));
            verify(&root, &altered, &root)
        };
        let valid_events = check_events(&with_events);
        let layer = &mut with_events["assets"]["ui"]["toggle button"]["details"]["events"][1]["asset"]
            ["layer"];
        *layer = json!(0);
        let duplicate_layer = check_events(&with_events);
        with_events["assets"]["ui"]["toggle button"]["details"]["events"][1]["asset"]["layer"] =
            json!(3);
        let invalid_layer = check_events(&with_events);
        let mut wrong_scene: Value = serde_json::from_str(&scene).unwrap();
        wrong_scene["scene"] = json!("gacha");
        let wrong_scene_name = check_events(&wrong_scene);
        let mut unknown_condition: Value = serde_json::from_str(&scene).unwrap();
        unknown_condition["asset_order"] = json!(["ui.button.confirm"]);
        unknown_condition["assets"]["ui"]["button"]["confirm"] = json!({
            "px":0,"py":0,"sx":1,"sy":1,"rotate":0,
            "transition":{"mode":"conditional","routes":[{"condition":"unregistered","scene":"title"}]}
        });
        let unknown_condition = check_events(&unknown_condition);
        fs::write(&scene_path, &scene).unwrap();
        let feature_failure = |features: &[&str]| {
            let mut feature_manifest = manifest.clone();
            feature_manifest["files"]
                .as_array_mut()
                .unwrap()
                .extend(features.iter().map(|feature| json!({"kind":feature})));
            verify(&root, &feature_manifest, &root).unwrap_err()
        };
        let missing_scenes = feature_failure(&["gacha_json", "quest_json"]);
        let mut wrong_scene_kind = manifest.clone();
        wrong_scene_kind["files"][1]["kind"] = json!("quest_json");
        let wrong_scene_kind = verify(&root, &wrong_scene_kind, &root);
        let invalid = json!({"scenes":[{"scene_name":"title","scene_id":1}]}).to_string();
        let mut invalid_manifest = manifest.clone();
        invalid_manifest["files"][0] = index_entry(&invalid);
        fs::write(&index_path, &invalid).unwrap();
        let invalid_id = verify(&root, &invalid_manifest, &root);
        for extension in EXTENSIONS.into_iter().chain(AUXILIARY_EXTENSIONS) {
            let directory = root.join(extension);
            fs::remove_file(directory.join("assets_dict.json")).unwrap();
            fs::remove_dir(directory).unwrap();
        }
        fs::remove_file(scene_path).unwrap();
        fs::remove_file(index_path).unwrap();
        fs::remove_dir(scene_root).unwrap();
        fs::remove_dir(root.join("assets")).unwrap();
        fs::remove_dir(root).unwrap();
        assert!(
            missing
                .unwrap_err()
                .contains("dictionary_scene_path_unavailable")
        );
        assert!(available.is_ok(), "{available:?}");
        assert_eq!(
            collision.unwrap_err(),
            "./assets/custom/options.json: dictionary_managed_path_conflict"
        );
        assert!(valid_events.is_ok(), "{valid_events:?}");
        assert!(duplicate_layer.unwrap_err().contains("Invalid child layer"));
        assert!(invalid_layer.unwrap_err().contains("Invalid child layer"));
        assert!(
            wrong_scene_name
                .unwrap_err()
                .contains("scene version or name mismatch")
        );
        assert!(
            wrong_scene_kind
                .unwrap_err()
                .contains("scene_index_manifest_mismatch")
        );
        assert!(missing_scenes.contains("gacha.json: gacha_json_required_scene_missing"));
        assert!(missing_scenes.contains("unit_list.json: gacha_json_required_scene_missing"));
        assert!(missing_scenes.contains("home.json: offline_required_scene_missing"));
        assert!(missing_scenes.contains("unit_enhance.json: offline_required_scene_missing"));
        assert!(missing_scenes.contains("unit_hub.json: quest_json_required_scene_missing"));
        assert!(missing_scenes.contains("unit_hub.json: gacha_json_required_scene_missing"));
        assert!(!missing_scenes.contains("/unit.json"));
        assert!(
            missing_scenes.contains("edit_quest_formation.json: quest_json_required_scene_missing")
        );
        assert!(missing_scenes.contains("loading.json: quest_json_required_scene_missing"));
        assert!(missing_scenes.contains("quest_select.json: quest_json_required_scene_missing"));
        assert!(missing_scenes.contains("quest_battle.json: quest_json_required_scene_missing"));
        assert!(missing_scenes.contains("result_quest.json: quest_json_required_scene_missing"));
        assert!(invalid_id.unwrap_err().contains("invalid SceneID"));
        let condition_error = unknown_condition.unwrap_err();
        assert!(
            condition_error.contains("scene_transition_condition_missing"),
            "{condition_error}"
        );
        assert!(condition_error.contains("ui.button.confirm"));
    }
}
