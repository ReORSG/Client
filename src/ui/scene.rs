use scene_logic::transition::{Route as SharedRoute, RouteError, Transition as SharedTransition};
use scene_logic::{
    document::{SceneDocument, TransitionBinding, TransitionBindingError, attached_text},
    transition::SceneName,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, DerefMut};

pub const SCENE_VERSION: u32 = scene_logic::migration::CURRENT_SCENE_VERSION;
pub use scene_logic::index::MAX_SCENE_ID;
const MAX_ASSETS: usize = 1000;
const MAX_ASSET_DEPTH: usize = 8;

pub fn valid_name(name: &str) -> bool {
    SceneName::new(name).is_some()
}

pub fn online_formation_entry_block(
    name: &str,
    connected: bool,
    online: bool,
) -> Option<&'static str> {
    if !matches!(name, "edit_arena_formation" | "edit_guild_formation") {
        return None;
    }
    if !connected {
        return Some("ONLINE_FORMATION_LOGIN_REQUIRED");
    }
    (!online).then_some("ONLINE_FORMATION_CONNECTION_REQUIRED")
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Scene(SceneDocument);

impl Deref for Scene {
    type Target = SceneDocument;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for Scene {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}
#[derive(Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum Transition {
    Normal { scene: String },
    Conditional { routes: Vec<Route> },
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Route {
    pub condition: String,
    pub scene: String,
}

pub(crate) struct ParsedTransition<'a> {
    value: &'a Value,
    binding: TransitionBinding<'a>,
}

impl Scene {
    fn remove_title_gameplay_buttons(&mut self) -> Result<(), String> {
        if self.scene != "title" {
            return Ok(());
        }
        let original_order =
            title_order_with_event_assets(&self.asset_order, &self.assets.ui.toggle);
        let mut removed = BTreeSet::new();
        self.assets.ui.button.retain(|name, button| {
            let targets_gameplay = title_gameplay_button(button);
            if targets_gameplay {
                removed.insert(format!("ui.button.{name}"));
            }
            !targets_gameplay
        });
        for toggle in self.assets.ui.toggle.values_mut() {
            remove_title_gameplay_events(toggle, &mut removed);
        }
        for toggle in self.assets.ui.toggle.values_mut() {
            remove_title_gameplay_hide_events(toggle, &removed);
        }
        for references in [
            &mut self.0.asset_order,
            &mut self.0.critical,
            &mut self.0.prefetch,
        ] {
            references.retain(|reference| !removed.contains(reference));
        }
        for group in self.scroll_groups.values_mut() {
            if let Some(members) = group["members"].as_array_mut() {
                members
                    .retain(|member| !member.as_str().is_some_and(|name| removed.contains(name)));
            }
        }
        if !removed.is_empty() {
            let order = original_order.ok_or("Invalid child layer")?;
            let layers = order
                .into_iter()
                .filter(|reference| !removed.contains(reference))
                .enumerate()
                .map(|(layer, reference)| (reference, layer))
                .collect();
            for toggle in self.assets.ui.toggle.values_mut() {
                update_title_event_layers(toggle, &layers);
            }
        }
        Ok(())
    }

    pub fn parse(text: &str, expected_name: &str) -> Result<Self, String> {
        Self::from_json_value(
            crate::serialization::json::parse_value(text)?,
            expected_name,
        )
    }

    pub(crate) fn from_json_value(value: Value, expected_name: &str) -> Result<Self, String> {
        let mut scene: Self = serde_json::from_value(value).map_err(|error| error.to_string())?;
        if scene.version != SCENE_VERSION
            || !valid_name(&scene.scene)
            || scene.scene != expected_name
        {
            return Err("scene version or name mismatch".into());
        }
        scene.validate_references()?;
        scene.remove_title_gameplay_buttons()?;
        scene.validate_attached_text()?;
        Ok(scene)
    }

    fn validate_attached_text(&self) -> Result<(), String> {
        let entries = self.entries();
        if !entries
            .into_values()
            .chain(self.assets.background.values())
            .chain(self.assets.bgm.values())
            .chain(self.assets.se.values())
            .any(has_attached_text)
        {
            return Ok(());
        }
        let layout = self
            .layout()
            .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
        attached_text(&layout)
            .map(|_| ())
            .map_err(|error| format!("Invalid Scene attached text: {error:?}"))
    }
    pub fn entries(&self) -> BTreeMap<String, &Value> {
        let mut entries = BTreeMap::new();
        for (prefix, map) in [
            ("ui.image", &self.assets.ui.image),
            ("ui.button", &self.assets.ui.button),
            ("ui.toggle button", &self.assets.ui.toggle),
            ("ui.window", &self.assets.ui.window),
            ("animation", &self.assets.animation),
        ] {
            for (name, value) in map {
                entries.insert(format!("{prefix}.{name}"), value);
            }
        }
        entries
    }

    pub fn dictionary_asset_paths(&self) -> Result<BTreeSet<&str>, &'static str> {
        let mut paths = BTreeSet::new();
        let entries = self.entries();
        for entry in entries
            .values()
            .copied()
            .chain(self.assets.background.values())
            .chain(self.assets.bgm.values())
            .chain(self.assets.se.values())
        {
            collect_dictionary_asset_paths(entry, &mut paths, 0)?;
        }
        Ok(paths)
    }
    fn validate_references(&self) -> Result<(), String> {
        for (name, entry) in &self.assets.bgm {
            let path = entry["file"]
                .as_str()
                .and_then(|file| file.strip_prefix("./assets/"));
            if !path.is_some_and(crate::assets::browser_policy::safe_asset) {
                return Err(format!("Invalid Scene BGM path: bgm.{name}"));
            }
        }
        let entries = self.entries();
        let order: BTreeSet<_> = self.asset_order.iter().collect();
        if entries.len() > MAX_ASSETS
            || order.len() != self.asset_order.len()
            || order.len() != entries.len()
            || order.iter().any(|key| !entries.contains_key(*key))
        {
            return Err("asset_order must contain each normal asset exactly once".into());
        }
        for (reference, entry) in &entries {
            if !reference.starts_with("ui.button.") {
                reject_button_appearance(entry).map_err(|error| format!("{reference}: {error}"))?;
            }
        }
        for (name, entry) in &self.assets.background {
            reject_button_appearance(entry)
                .map_err(|error| format!("background.{name}: {error}"))?;
        }
        for list in [&self.critical, &self.prefetch] {
            let mut all_entries = entries.clone();
            for (prefix, map) in [
                ("bgm", &self.assets.bgm),
                ("se", &self.assets.se),
                ("background", &self.assets.background),
            ] {
                for (name, value) in map {
                    all_entries.insert(format!("{prefix}.{name}"), value);
                }
            }
            let unique: BTreeSet<_> = list.iter().collect();
            if unique.len() != list.len() || list.iter().any(|key| !all_entries.contains_key(key)) {
                return Err("invalid critical/prefetch reference".into());
            }
        }
        self.button_transitions()?;
        Ok(())
    }

    pub(crate) fn button_transitions(&self) -> Result<Vec<(String, ParsedTransition<'_>)>, String> {
        let mut transitions = Vec::new();
        for (name, button) in &self.assets.ui.button {
            collect_button_transition(name, button, &mut transitions)?;
        }
        for toggle in self.assets.ui.toggle.values() {
            collect_shown_transitions(toggle, 0, &mut transitions)?;
        }
        Ok(transitions)
    }
}

fn has_attached_text(entry: &Value) -> bool {
    entry.get("texts").is_some()
        || entry["events"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|event| event["type"] == "show")
            .any(|event| has_attached_text(&event["asset"]["data"]))
}

fn reject_button_appearance(entry: &Value) -> Result<(), &'static str> {
    if entry.get("repeat_width").is_some()
        || entry.get("press_scale").is_some()
        || entry["state"].as_object().is_some_and(|states| {
            states
                .values()
                .any(|state| state.get("repeat").is_some() || state.get("edge_layout").is_some())
        })
    {
        return Err("button appearance is only valid on a normal button");
    }
    Ok(())
}

fn title_gameplay_button(button: &Value) -> bool {
    let gameplay_destination = |scene: &Value| {
        matches!(
            scene.as_str(),
            Some(
                "home"
                    | "gacha"
                    | "unit_hub"
                    | "unit_list"
                    | "unit_detail"
                    | "unit_enhance"
                    | "edit_quest_formation"
                    | "edit_arena_formation"
                    | "edit_guild_formation"
                    | "quest_select"
                    | "loading"
                    | "quest_battle"
                    | "result_quest"
            )
        )
    };
    let transition = &button["transition"];
    gameplay_destination(&transition["scene"])
        || transition["routes"].as_array().is_some_and(|routes| {
            routes
                .iter()
                .any(|route| gameplay_destination(&route["scene"]))
        })
}

fn title_event_reference(asset: &Value) -> Option<String> {
    let group = asset["group"].as_str()?;
    let name = asset["name"].as_str()?;
    Some(if group == "animation" {
        format!("animation.{name}")
    } else {
        format!("ui.{group}.{name}")
    })
}

fn title_order_with_event_assets(
    roots: &[String],
    toggles: &BTreeMap<String, Value>,
) -> Option<Vec<String>> {
    fn collect(toggle: &Value, layers: &mut BTreeMap<usize, String>) -> Option<()> {
        for event in toggle["events"].as_array().into_iter().flatten() {
            if event["type"] != "show" {
                continue;
            }
            let asset = &event["asset"];
            let layer = usize::try_from(asset["layer"].as_u64()?).ok()?;
            if layers
                .insert(layer, title_event_reference(asset)?)
                .is_some()
            {
                return None;
            }
            if asset["group"] == "toggle button" {
                collect(&asset["data"], layers)?;
            }
        }
        Some(())
    }
    let mut layers = BTreeMap::new();
    for toggle in toggles.values() {
        collect(toggle, &mut layers)?;
    }
    let mut order = roots.to_vec();
    for (layer, reference) in layers {
        if layer > order.len() {
            return None;
        }
        order.insert(layer, reference);
    }
    Some(order)
}

fn update_title_event_layers(toggle: &mut Value, layers: &BTreeMap<String, usize>) {
    for event in toggle["events"].as_array_mut().into_iter().flatten() {
        if event["type"] != "show" {
            continue;
        }
        let asset = &mut event["asset"];
        if let Some(layer) =
            title_event_reference(asset).and_then(|reference| layers.get(&reference))
        {
            // A surviving asset's new layer is its rank among surviving assets.
            asset["layer"] = serde_json::json!(layer);
        }
        if asset["group"] == "toggle button" {
            update_title_event_layers(&mut asset["data"], layers);
        }
    }
}

fn remove_title_gameplay_events(toggle: &mut Value, removed: &mut BTreeSet<String>) {
    let Some(events) = toggle.get_mut("events").and_then(Value::as_array_mut) else {
        return;
    };
    events.retain_mut(|event| match event["type"].as_str() {
        Some("show")
            if event["asset"]["group"] == "button"
                && title_gameplay_button(&event["asset"]["data"]) =>
        {
            if let Some(name) = event["asset"]["name"].as_str() {
                removed.insert(format!("ui.button.{name}"));
            }
            false
        }
        Some("show") if event["asset"]["group"] == "toggle button" => {
            remove_title_gameplay_events(&mut event["asset"]["data"], removed);
            true
        }
        _ => true,
    });
}

fn remove_title_gameplay_hide_events(toggle: &mut Value, removed: &BTreeSet<String>) {
    let Some(events) = toggle.get_mut("events").and_then(Value::as_array_mut) else {
        return;
    };
    events.retain_mut(|event| match event["type"].as_str() {
        Some("hide" | "show_existing") => !event["target"]
            .as_str()
            .is_some_and(|target| removed.contains(target)),
        Some("show") if event["asset"]["group"] == "toggle button" => {
            remove_title_gameplay_hide_events(&mut event["asset"]["data"], removed);
            true
        }
        _ => true,
    });
}

fn collect_button_transition<'a>(
    name: &str,
    button: &'a Value,
    transitions: &mut Vec<(String, ParsedTransition<'a>)>,
) -> Result<(), String> {
    validate_button_appearance(button).map_err(|error| format!("ui.button.{name}: {error}"))?;
    if button.get("action").is_some() {
        return Err(format!("ui.button.{name}: Scene v52 has no action key"));
    }
    if let Some(value) = button.get("transition") {
        let transition =
            ParsedTransition::parse(value).map_err(|error| format!("ui.button.{name}: {error}"))?;
        transitions.push((format!("ui.button.{name}"), transition));
    }
    Ok(())
}

fn validate_button_appearance(button: &Value) -> Result<(), &'static str> {
    use crate::serialization::value::number;
    if button
        .get("press_scale")
        .is_some_and(|value| !number(value).is_some_and(|scale| (0.02..=1.0).contains(&scale)))
    {
        return Err("invalid press_scale");
    }
    let repeated = if let Some(width) = button.get("repeat_width") {
        if !width
            .as_u64()
            .is_some_and(|width| (1..=8192).contains(&width))
        {
            return Err("invalid repeat_width");
        }
        true
    } else {
        false
    };
    if repeated || button.get("press_scale").is_some() {
        let states = button["state"].as_object().ok_or("missing button states")?;
        if states.len() != 2 || !states.contains_key("idle") || !states.contains_key("on push") {
            return Err("expected idle and on push states");
        }
    }
    for name in ["idle", "on push"] {
        let state = &button["state"][name];
        if repeated {
            validate_button_part(state, true, true)?;
            validate_button_part(&state["repeat"], false, true)?;
            if let Some(layout) = state.get("edge_layout") {
                let layout = layout.as_object().ok_or("invalid edge_layout")?;
                match layout.get("mode").and_then(Value::as_str) {
                    Some("left" | "right") if layout.len() == 1 => {}
                    Some("both")
                        if layout.len() == 3
                            && ["left", "right"].iter().all(|key| {
                                layout
                                    .get(*key)
                                    .and_then(Value::as_u64)
                                    .is_some_and(|n| (1..=8192).contains(&n))
                            }) => {}
                    Some("separate") if layout.len() == 2 => validate_button_part(
                        layout.get("right").ok_or("missing right edge")?,
                        false,
                        true,
                    )?,
                    _ => return Err("invalid edge_layout"),
                }
            }
        } else if state.get("repeat").is_some() || state.get("edge_layout").is_some() {
            return Err("button repeat requires repeat_width");
        } else if button.get("press_scale").is_some() {
            validate_button_part(state, false, false)?;
        }
    }
    Ok(())
}

fn validate_button_part(part: &Value, edge: bool, optional_uv: bool) -> Result<(), &'static str> {
    use crate::serialization::value::number;
    let safe = |path: &Value| {
        path.as_str()
            .and_then(|path| path.strip_prefix("./assets/"))
            .is_some_and(crate::assets::browser_policy::safe_asset)
    };
    let fields = part.as_object().ok_or("missing button image source")?;
    if fields.keys().any(|key| match key.as_str() {
        "file" | "uv" | "source" => false,
        "repeat" | "edge_layout" => !edge,
        _ => true,
    }) {
        return Err("invalid button image fields");
    }
    if let Some(source) = part.get("source") {
        if part.get("file").is_some()
            || part.get("uv").is_some()
            || source["type"] != "plist_sprite"
            || !safe(&source["plist"])
            || source["sprite"].as_str().is_none_or(str::is_empty)
        {
            return Err("invalid button sprite source");
        }
    } else {
        if !safe(&part["file"]) {
            return Err("invalid button image path");
        }
        if let Some(uv) = part.get("uv") {
            let coords = ["u0", "v0", "u1", "v1"].map(|key| number(&uv[key]));
            let [Some(u0), Some(v0), Some(u1), Some(v1)] = coords else {
                return Err("invalid button UV");
            };
            if uv.as_object().is_none_or(|uv| uv.len() != 4)
                || u0 < 0.0
                || v0 < 0.0
                || u1 > 1.0
                || v1 > 1.0
                || u0 >= u1
                || v0 >= v1
            {
                return Err("invalid button UV");
            }
        } else if !optional_uv {
            return Err("missing button UV");
        }
    }
    Ok(())
}

fn shown_assets(entry: &Value) -> impl Iterator<Item = &Value> {
    entry["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|event| event["type"] == "show")
        .map(|event| &event["asset"])
}

fn collect_shown_transitions<'a>(
    toggle: &'a Value,
    depth: usize,
    transitions: &mut Vec<(String, ParsedTransition<'a>)>,
) -> Result<(), String> {
    for asset in shown_assets(toggle) {
        if depth == MAX_ASSET_DEPTH {
            return Err("Invalid nested asset reference".into());
        }
        match asset["group"].as_str() {
            Some("button") => {
                let name = asset["name"].as_str().ok_or("Invalid nested asset name")?;
                collect_button_transition(name, &asset["data"], transitions)?;
            }
            Some("toggle button") => {
                reject_button_appearance(&asset["data"])?;
                collect_shown_transitions(&asset["data"], depth + 1, transitions)?
            }
            _ => reject_button_appearance(&asset["data"])?,
        }
    }
    Ok(())
}

fn insert_dictionary_asset_path<'a>(entry: &'a Value, paths: &mut BTreeSet<&'a str>) {
    for path in [entry["file"].as_str(), entry["source"]["plist"].as_str()]
        .into_iter()
        .flatten()
    {
        paths.insert(path);
    }
}

pub(super) fn collect_placed_dictionary_paths<'a>(entry: &'a Value, paths: &mut BTreeSet<&'a str>) {
    insert_dictionary_asset_path(entry, paths);
    if let Some(states) = entry["state"].as_object() {
        for state in states.values() {
            insert_dictionary_asset_path(state, paths);
            insert_dictionary_asset_path(&state["repeat"], paths);
            insert_dictionary_asset_path(&state["edge_layout"]["right"], paths);
        }
    }
    if let Some(textures) = entry["embedded_textures"].as_array() {
        paths.extend(
            textures
                .iter()
                .filter_map(|texture| texture["plist"].as_str()),
        );
    }
}

fn collect_dictionary_asset_paths<'a>(
    entry: &'a Value,
    paths: &mut BTreeSet<&'a str>,
    depth: usize,
) -> Result<(), &'static str> {
    if depth > MAX_ASSET_DEPTH {
        return Err("Invalid nested asset reference");
    }
    collect_placed_dictionary_paths(entry, paths);
    for asset in shown_assets(entry) {
        collect_dictionary_asset_paths(&asset["data"], paths, depth + 1)?;
    }
    Ok(())
}

pub fn select_bgm(registry: &Value, requested: Option<&str>) -> Result<Value, &'static str> {
    use scene_logic::audio::{BgmSelection, BgmTarget, select_bgm};

    let registry = registry.as_object().ok_or("Invalid Scene BGM registry")?;
    let names = registry.keys().map(String::as_str).collect();
    let selection = requested.map_or(BgmSelection::Automatic, BgmSelection::Named);
    let target = select_bgm(&names, selection).map_err(|_| "Unknown Scene BGM registration")?;
    Ok(match target {
        BgmTarget::Play(name) => serde_json::json!(format!("bgm.{name}")),
        BgmTarget::Keep | BgmTarget::Silence => Value::Null,
    })
}

impl Transition {
    pub fn validate(&self) -> Result<(), String> {
        self.with_shared(|_| Ok(()))
    }

    fn with_shared<T>(
        &self,
        operation: impl FnOnce(SharedTransition<'_>) -> Result<T, String>,
    ) -> Result<T, String> {
        match self {
            Self::Normal { scene } => {
                let scene = SceneName::new(scene).ok_or("invalid scene destination")?;
                operation(SharedTransition::normal(scene))
            }
            Self::Conditional { routes } => {
                let routes = routes
                    .iter()
                    .map(|route| {
                        Ok(SharedRoute {
                            scene: SceneName::new(&route.scene)
                                .ok_or("invalid conditional route")?,
                            condition: &route.condition,
                        })
                    })
                    .collect::<Result<Vec<_>, &str>>()?;
                let transition =
                    SharedTransition::conditional(&routes).map_err(|error| match error {
                        RouteError::InvalidCount => "invalid routes",
                        _ => "invalid conditional route",
                    })?;
                operation(transition)
            }
        }
    }

    pub fn resolve(&self, conditions: &BTreeMap<String, bool>) -> Result<Option<String>, String> {
        self.with_shared(|transition| {
            transition
                .resolve(|condition| conditions.get(condition).copied())
                .map(|scene| scene.map(|name| name.as_str().to_owned()))
                .map_err(|error| match error {
                    RouteError::UnboundCondition(name) => format!("unbound condition: {name}"),
                    _ => "invalid conditional route".into(),
                })
        })
    }
}

impl<'a> ParsedTransition<'a> {
    pub(crate) fn parse(value: &'a Value) -> Result<Self, &'static str> {
        let binding = TransitionBinding::parse(value).map_err(|error| match error {
            TransitionBindingError::Routes(RouteError::InvalidCount) => "invalid routes",
            TransitionBindingError::Scene if value["mode"] == "normal" => {
                "invalid scene destination"
            }
            TransitionBindingError::Scene
            | TransitionBindingError::Condition
            | TransitionBindingError::Routes(_) => "invalid conditional route",
            _ => "invalid transition shape",
        })?;
        Ok(Self { value, binding })
    }

    pub(crate) fn binding(&self) -> SharedTransition<'_> {
        self.binding.as_transition()
    }

    pub(super) fn reference_issue(
        &self,
        reference: &str,
        known_scene: impl Fn(SceneName<'_>) -> bool,
        known_condition: impl Fn(&str) -> bool,
    ) -> Option<Value> {
        let errors = self.binding().diagnostics(known_scene, known_condition);
        if errors.is_empty() {
            return None;
        }
        if self.value["mode"] == "normal" {
            return Some(serde_json::json!({"reference":reference,"scene":self.value["scene"]}));
        }
        self.value["routes"].as_array()?.iter().find_map(|route| {
            let missing_scene = errors.iter().any(|error| {
                matches!(error, RouteError::MissingScene(scene) if route["scene"] == scene.as_str())
            });
            let missing_condition = errors.iter().any(|error| {
                matches!(error, RouteError::UnboundCondition(condition) if route["condition"] == *condition)
            });
            (missing_scene || missing_condition).then(|| serde_json::json!({
                "reference":reference,"scene":route["scene"],"condition":route["condition"],
                "missingScene":missing_scene,"missingCondition":missing_condition,
            }))
        })
    }
}
