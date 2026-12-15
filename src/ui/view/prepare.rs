use super::{View, drawing::image_states, group_viewport};
use crate::presentation::scene_geometry;
use crate::serialization::value::Outcome;
use scene_logic::{
    document::{DocumentLayoutError, SceneDocument},
    edit::{AssetRef, Kind},
    layout::{LayoutError, Node},
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn required_references<'a>(
    critical: impl Iterator<Item = &'a str>,
    visibility: Option<&'a Value>,
    bgm: Option<&'a str>,
) -> Vec<&'a str> {
    let visible = visibility
        .and_then(|value| value["visible"].as_array())
        .into_iter()
        .flatten()
        .filter(|entry| entry[1] == true)
        .filter_map(|entry| entry[0].as_str());
    let mut seen = BTreeSet::new();
    critical
        .chain(visible)
        .chain(bgm)
        .filter(|reference| seen.insert(*reference))
        .collect()
}

impl View {
    pub(super) fn load_plan(
        &self,
        scene: &Value,
        bgm: &Value,
        critical_only: bool,
        require_visible: bool,
    ) -> Outcome {
        let critical = scene["critical"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|reference| reference.as_str().ok_or("Invalid Scene critical reference"))
            .collect::<Result<Vec<_>, _>>()?;
        let visibility = require_visible.then(|| self.visibility()).transpose()?;
        let required_bgm = if require_visible { bgm.as_str() } else { None };
        let required = required_references(critical.into_iter(), visibility.as_ref(), required_bgm);
        let prefetch = !critical_only && !require_visible;
        let prefetched: Vec<_> = scene["prefetch"]
            .as_array()
            .filter(|_| prefetch)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let eager: BTreeSet<_> = required
            .iter()
            .copied()
            .chain(prefetched.iter().copied())
            .collect();
        let models: Vec<_> = self
            .models
            .iter()
            .filter(|(reference, model)| {
                eager.contains(reference.as_str()) || (prefetch && model["prefetch"] == true)
            })
            .map(|(reference, _)| reference)
            .collect();
        let mut seen_audio = BTreeSet::new();
        let audio: Vec<_> = required
            .iter()
            .copied()
            .chain(prefetched)
            .chain(bgm.as_str().filter(|_| !critical_only))
            .filter(|reference| {
                matches!(reference.split_once('.'), Some(("bgm" | "se", _)))
                    && seen_audio.insert(*reference)
            })
            .collect();
        Ok(json!({"required":required,"models":models,"audio":audio,
            "groupVisibility":visibility.as_ref().map(|value| &value["groupVisibility"])}))
    }

    fn register(
        &mut self,
        reference: &AssetRef,
        node: &Node<'_, Value>,
        layer: Option<usize>,
    ) -> Result<(), &'static str> {
        let kind = match reference.parts().0 {
            Kind::Image => "image",
            Kind::Button => "button",
            Kind::Toggle => "toggle button",
            Kind::Window => "window",
            Kind::Animation => "animation",
            Kind::Background => "background",
            Kind::Bgm | Kind::Se => return Ok(()),
        };
        let reference = reference.as_str();
        let data = node.data;
        let parent = node.owner.as_ref().map(AssetRef::as_str);
        let mut model = json!({"ref":reference,"kind":kind,"data":data,"parent":parent,
            "imageStates":image_states(kind)});
        if parent.is_some() {
            model["layer"] = json!(layer);
            model["critical"] = json!(node.loading.critical);
            model["prefetch"] = json!(node.loading.prefetch);
        }
        if kind == "toggle button" {
            if !matches!(data["default"].as_str(), Some("on" | "off")) {
                return Err("Invalid toggle default");
            }
            model["on"] = json!(data["default"] == "on");
        }
        model["matrix"] = if kind == "background" {
            json!([1, 0, 0, 1, 0, 0])
        } else if kind == "window" {
            scene_geometry::validate_window(data)?;
            // Window geometry consumes axis scale before rotation and reflection.
            scene_geometry::dispatch("windowTransform", &json!([data]))?
        } else {
            scene_geometry::dispatch("transform", &json!([data]))?
        };
        self.models.insert(reference.to_owned(), model);
        Ok(())
    }
    fn groups(&mut self, scene: &Value) -> Result<(), &'static str> {
        if let Some(groups) = scene["scroll_groups"].as_object() {
            for (name, data) in groups {
                if group_viewport(data).is_none() {
                    return Err("Invalid scroll group");
                }
                for reference in data["members"]
                    .as_array()
                    .ok_or("Invalid scroll group members")?
                {
                    let model = self
                        .models
                        .get_mut(reference.as_str().ok_or("Invalid scroll membership")?)
                        .ok_or("Invalid scroll membership")?;
                    if model.get("group").is_some() {
                        return Err("Invalid scroll membership");
                    }
                    model["group"] = json!(name);
                }
                let mut group = data.clone();
                group["x"] = json!(0);
                group["y"] = json!(0);
                self.groups.insert(name.clone(), group);
            }
        }
        Ok(())
    }
    pub(super) fn prepare(scene: &Value) -> Result<Self, &'static str> {
        let document: SceneDocument =
            serde_json::from_value(scene.clone()).map_err(|_| "Invalid Scene document")?;
        let layout = document.layout().map_err(layout_error)?;
        let layers: BTreeMap<_, _> = layout
            .layers
            .iter()
            .enumerate()
            .map(|(layer, reference)| (reference, layer))
            .collect();
        let mut state = Self {
            order: layout
                .layers
                .iter()
                .map(|reference| reference.as_str().to_owned())
                .collect(),
            ..Self::default()
        };
        for (reference, node) in &layout.nodes {
            if reference.parts().0 == Kind::Background {
                continue;
            }
            state.register(reference, node, layers.get(reference).copied())?;
        }
        state.groups(scene)?;
        state.validate_events(scene)?;
        if let Some((reference, node)) = layout
            .nodes
            .iter()
            .find(|(reference, _)| reference.as_str() == "background.main")
        {
            state.register(reference, node, None)?;
        }
        Ok(state)
    }
}

fn layout_error(error: DocumentLayoutError) -> &'static str {
    match error {
        DocumentLayoutError::Layout(LayoutError::InvalidLayer(_)) => "Invalid child layer",
        DocumentLayoutError::Layout(
            LayoutError::InvalidOrder(_) | LayoutError::MissingOrder(_),
        ) => "Invalid asset order",
        DocumentLayoutError::InvalidShow(_) => "Invalid show event",
        _ => "Invalid Scene asset layout",
    }
}
