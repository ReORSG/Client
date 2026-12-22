use scene_logic::transition::{Route as SharedRoute, RouteError, Transition as SharedTransition};
use scene_logic::{
    document::{
        AudioBindings, EffectBindingError, SceneDocument, TransitionBinding,
        TransitionBindingError, attached_text, button_transitions, resolve_attached_effect,
    },
    edit::{AssetRef, Kind},
    layout::{Node, SceneLayout},
    transition::SceneName,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, DerefMut};

pub const SCENE_VERSION: u32 = scene_logic::migration::CURRENT_SCENE_VERSION;
pub use scene_logic::index::MAX_SCENE_ID;

pub fn valid_name(name: &str) -> bool {
    SceneName::new(name).is_some()
}

pub(crate) fn layer_reference(value: &str) -> Option<(usize, AssetRef)> {
    if let Some(reference) = AssetRef::parse(value) {
        return Some((0, reference));
    }
    if let Some((layer, reference)) = value.split_once('/') {
        let index = layer.parse::<usize>().ok()?;
        if index == 0 || index.to_string() != layer {
            return None;
        }
        Some((index, AssetRef::parse(reference)?))
    } else {
        None
    }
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
    Back,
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
    fn remove_title_gameplay_buttons(&mut self, original_order: Vec<AssetRef>) {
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
            let layers = original_order
                .into_iter()
                .filter(|reference| !removed.contains(reference.as_str()))
                .enumerate()
                .map(|(layer, reference)| (reference.as_str().to_owned(), layer))
                .collect();
            for toggle in self.assets.ui.toggle.values_mut() {
                update_title_event_layers(toggle, &layers);
            }
        }
    }

    pub fn parse(text: &str, expected_name: &str) -> Result<Self, String> {
        Self::from_json_value(
            crate::serialization::json::parse_value(text)?,
            expected_name,
        )
    }

    pub(crate) fn parse_resolved_authored(text: &str, expected_name: &str) -> Result<Self, String> {
        Self::from_resolved_authored_value(
            crate::serialization::json::parse_value(text)?,
            expected_name,
        )
    }

    pub(crate) fn from_resolved_authored_value(
        value: Value,
        expected_name: &str,
    ) -> Result<Self, String> {
        let scene = Self::decode_value(value, Some(expected_name))?;
        let layout = scene.validated_layout()?;
        Self::validate_attached_text(&layout)?;
        Ok(scene)
    }

    pub(crate) fn from_json_value(value: Value, expected_name: &str) -> Result<Self, String> {
        let document = SceneDocument::from_value(value.clone(), Some(expected_name))?;
        let mut projected = value;
        // Publication-time structural validation has no local material. The shared
        // renderer validators require paths, so use a temporary identity per raw hash.
        scene_logic::document::resolve_scene_asset_references(&mut projected, |reference| {
            Ok(Some(format!(
                "./assets/{}/{}",
                reference.sha256, reference.name
            )))
        })?;
        Self::from_resolved_authored_value(projected, expected_name)?;
        let mut scene = Self(document);
        if scene.scene == "title" {
            let layout = scene
                .layout()
                .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
            scene.remove_title_gameplay_buttons(layout.layers);
            scene
                .layout()
                .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
        }
        Ok(scene)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn from_resolved_json_value(
        value: Value,
        expected_name: &str,
    ) -> Result<Self, String> {
        let mut scene = Self::decode_value(value, Some(expected_name))?;
        let layout = scene.validated_layout()?;
        Self::validate_attached_text(&layout)?;
        if scene.scene == "title" {
            scene.remove_title_gameplay_buttons(layout.layers);
            scene
                .layout()
                .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
        }
        Ok(scene)
    }

    pub(crate) fn decode_value(value: Value, expected_name: Option<&str>) -> Result<Self, String> {
        crate::assets::image_source::validate_scene_plist_sources(&value)?;
        let document = SceneDocument::from_resolved_value(value, expected_name)?;
        for (name, entry) in &document.assets.background {
            let Some(button) = entry.get("button") else {
                continue;
            };
            if name != "main"
                || !button.as_object().is_some_and(|fields| {
                    fields
                        .keys()
                        .all(|key| matches!(key.as_str(), "se" | "transition"))
                })
            {
                return Err(format!("background.{name}: invalid background button"));
            }
            resolve_attached_effect(button, |name| document.assets.se.get(name))
                .map_err(|_| format!("background.{name}: invalid background button SE"))?;
            if let Some(value) = button.get("transition") {
                TransitionBinding::parse(value).map_err(|error| {
                    format!("background.{name}: {}", transition_error(value, error))
                })?;
            }
        }
        Ok(Self(document))
    }

    fn validate_attached_text(layout: &SceneLayout<'_, Value>) -> Result<(), String> {
        // Scene v2 identifies fonts by imported filename. Only the shared label
        // validator needs an AssetPath. Keep its path out of the Scene and load plan.
        let mut labels = BTreeMap::new();
        for (reference, node) in &layout.nodes {
            let Some(texts) = node.data.get("texts") else {
                continue;
            };
            let mut texts = texts.clone();
            if let Some(entries) = texts.as_array_mut() {
                for entry in entries {
                    let Some(name) = entry["font"].as_str() else {
                        continue;
                    };
                    let extension = name.rsplit_once('.').filter(|(stem, _)| {
                        !stem.is_empty()
                            && !name.contains(['/', '\\'])
                            && !name.chars().any(char::is_control)
                    });
                    if let Some((_, ext)) = extension {
                        entry["font"] = Value::String(format!("./assets/font.{ext}"));
                    } else {
                        return Err(format!(
                            "Invalid Scene attached text: {} FontPath",
                            reference.as_str()
                        ));
                    }
                }
            }
            labels.insert(reference, serde_json::json!({"texts":texts}));
        }
        let nodes = labels
            .iter()
            .map(|(&reference, data)| {
                let original = &layout.nodes[reference];
                (
                    reference.clone(),
                    Node {
                        data,
                        owner: original.owner.clone(),
                        loading: original.loading,
                    },
                )
            })
            .collect();
        attached_text(&SceneLayout {
            nodes,
            layers: Vec::new(),
        })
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
        self.declared_dictionary_paths()
            .map_err(|_| "Invalid Scene resource layout")
    }

    pub fn atlas_sources(&self) -> Result<Vec<&Value>, &'static str> {
        let mut sources = Vec::new();
        self.visit_resource_entries(|entry, _| {
            sources.extend(placed_atlas_sources(entry));
        })?;
        Ok(sources)
    }

    pub fn animation_sources(&self) -> Result<Vec<&Value>, &'static str> {
        let mut sources = Vec::new();
        self.visit_resource_entries(|entry, is_animation| {
            if is_animation {
                sources.push(entry);
            }
        })?;
        Ok(sources)
    }

    pub fn first_unresolved_sound_effect(&self) -> Result<Option<String>, &'static str> {
        let mut unresolved = None;
        self.visit_resource_entries(|entry, _| {
            if unresolved.is_some() {
                return;
            }
            unresolved = self.unresolved_sound_effect(entry);
        })?;
        Ok(unresolved)
    }

    pub(crate) fn startup_resource_references(&self) -> Result<Value, &'static str> {
        let files = self.dictionary_asset_paths()?;
        let mut atlases = Vec::new();
        let mut animations = Vec::new();
        let mut unresolved_se = None;
        self.visit_resource_entries(|entry, is_animation| {
            atlases.extend(placed_atlas_sources(entry));
            if is_animation {
                animations.push(entry);
            }
            if unresolved_se.is_none() {
                unresolved_se = self.unresolved_sound_effect(entry);
            }
        })?;
        Ok(serde_json::json!({
            "files": files, "atlases": atlases, "animations": animations, "unresolved_se": unresolved_se,
            "overlays": self.overlays,
        }))
    }

    fn unresolved_sound_effect(&self, entry: &Value) -> Option<String> {
        let entry = entry.get("button").unwrap_or(entry);
        match resolve_attached_effect(entry, |name| self.assets.se.get(name)) {
            Ok(_) => None,
            Err(EffectBindingError::UnknownName(name)) => Some(name.to_owned()),
            Err(EffectBindingError::InvalidName) => Some(
                entry["se"]
                    .as_str()
                    .map_or_else(|| entry["se"].to_string(), str::to_owned),
            ),
        }
    }

    fn visit_resource_entries<'a>(
        &'a self,
        mut visit: impl FnMut(&'a Value, bool),
    ) -> Result<(), &'static str> {
        let layout = self.layout().map_err(|_| "Invalid Scene resource layout")?;
        for (reference, node) in &layout.nodes {
            visit(node.data, reference.parts().0 == Kind::Animation);
        }
        Ok(())
    }
    fn validated_layout(&self) -> Result<SceneLayout<'_, Value>, String> {
        let layout = self
            .layout()
            .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
        AudioBindings::from_layout(&layout).map_err(|error| {
            format!(
                "Invalid Scene audio registration: {}: {:?}",
                error.reference.as_str(),
                error.error
            )
        })?;
        Self::transitions_in_layout(&layout)?;
        Ok(layout)
    }

    pub(crate) fn button_transitions(&self) -> Result<Vec<(String, ParsedTransition<'_>)>, String> {
        let layout = self
            .layout()
            .map_err(|error| format!("Invalid Scene layout: {error:?}"))?;
        Self::parse_transitions(&layout)
    }

    fn transitions_in_layout<'a>(
        layout: &SceneLayout<'a, Value>,
    ) -> Result<Vec<(String, ParsedTransition<'a>)>, String> {
        for (reference, node) in &layout.nodes {
            match reference.parts().0 {
                Kind::Button => validate_button_appearance(node.data),
                Kind::Toggle => validate_toggle_appearance(node.data),
                Kind::Bgm | Kind::Se => Ok(()),
                _ => reject_button_appearance(node.data),
            }
            .map_err(|error| format!("{}: {error}", reference.as_str()))?;
        }
        Self::parse_transitions(layout)
    }

    fn parse_transitions<'a>(
        layout: &SceneLayout<'a, Value>,
    ) -> Result<Vec<(String, ParsedTransition<'a>)>, String> {
        let transitions = button_transitions(layout).map_err(|(reference, error)| {
            let data = layout.nodes[&reference].data;
            let value = if reference.parts().0 == Kind::Background {
                &data["button"]["transition"]
            } else {
                &data["transition"]
            };
            format!("{}: {}", reference.as_str(), transition_error(value, error))
        })?;
        Ok(transitions
            .into_iter()
            .map(|(reference, binding)| {
                let data = layout.nodes[&reference].data;
                let value = if reference.parts().0 == Kind::Background {
                    &data["button"]["transition"]
                } else {
                    &data["transition"]
                };
                (
                    reference.as_str().to_owned(),
                    ParsedTransition { value, binding },
                )
            })
            .collect())
    }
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
                "user/home"
                    | "gacha/gacha_top"
                    | "user/unit/hub_top"
                    | "user/unit/character_list"
                    | "unit_detail"
                    | "item_list"
                    | "unit_enhance"
                    | "quest/quest_edit_formation"
                    | "quest/assist_select"
                    | "memorial/top"
                    | "select_party"
                    | "edit_quest_formation"
                    | "edit_arena_formation"
                    | "edit_guild_formation"
                    | "quest/quest_select"
                    | "loading"
                    | "quest/quest_battle"
                    | "quest/quest_result"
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

fn validate_button_appearance(button: &Value) -> Result<(), &'static str> {
    use scene_logic::{
        asset::PathUse,
        document::{VisualError, button_appearance},
    };

    button_appearance(button, PathUse::Runtime)
        .map(|_| ())
        .map_err(|error| match error {
            VisualError::Field("press_scale") => "invalid press_scale",
            VisualError::Field("button width") => "invalid repeat_width or edge width",
            VisualError::Field("repeat_width") => "button repeat requires repeat_width",
            VisualError::Field("state") => "expected idle and on push states",
            VisualError::Field("edge_layout") => "invalid edge_layout",
            VisualError::Field("uv") => "invalid or missing button UV",
            VisualError::Path(_) => "invalid button image path or sprite",
            VisualError::Field(_) | VisualError::MixedSource => "invalid button image source",
        })
}

fn validate_toggle_appearance(toggle: &Value) -> Result<(), &'static str> {
    use scene_logic::{
        asset::PathUse,
        document::{VisualError, visual_sources},
    };

    reject_button_appearance(toggle)?;
    visual_sources(Kind::Toggle, toggle, PathUse::Runtime)
        .map(|_| ())
        .map_err(|error| match error {
            VisualError::Field("state") => "expected off and on states",
            VisualError::Field("uv") => "invalid or missing toggle UV",
            _ => "invalid toggle image source",
        })
}

fn placed_image_parts(entry: &Value) -> impl Iterator<Item = &Value> {
    std::iter::once(entry).chain(
        entry["state"]
            .as_object()
            .into_iter()
            .flat_map(|states| states.values())
            .flat_map(|state| [state, &state["repeat"], &state["edge_layout"]["right"]]),
    )
}

fn placed_atlas_sources(entry: &Value) -> impl Iterator<Item = &Value> {
    placed_image_parts(entry)
        .map(|part| &part["source"])
        .filter(|source| source["plist"].is_string())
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
            Self::Back => operation(SharedTransition::back()),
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

fn transition_error(value: &Value, error: TransitionBindingError<'_>) -> &'static str {
    match error {
        TransitionBindingError::Routes(RouteError::InvalidCount) => "invalid routes",
        TransitionBindingError::Scene if value["mode"] == "normal" => "invalid scene destination",
        TransitionBindingError::Scene
        | TransitionBindingError::Condition
        | TransitionBindingError::Routes(_) => "invalid conditional route",
        TransitionBindingError::InlineAction => "Scene v52 has no action key",
        TransitionBindingError::InvalidOwner => "transition is only valid on a normal button",
        TransitionBindingError::Shape => "invalid transition shape",
    }
}

impl<'a> ParsedTransition<'a> {
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn parse(value: &'a Value) -> Result<Self, &'static str> {
        let binding =
            TransitionBinding::parse(value).map_err(|error| transition_error(value, error))?;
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
