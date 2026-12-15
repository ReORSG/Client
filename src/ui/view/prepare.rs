use super::{View, drawing::image_states};
use crate::presentation::scene_geometry;
use crate::serialization::value::{Outcome, number};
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
        reference: String,
        kind: &str,
        data: &Value,
        parent: Option<&str>,
        depth: usize,
        metadata: Value,
    ) -> Result<(), &'static str> {
        if depth > 8 || self.models.contains_key(&reference) {
            return Err("Invalid nested asset reference");
        }
        if ![
            "image",
            "button",
            "toggle button",
            "window",
            "animation",
            "background",
        ]
        .contains(&kind)
        {
            return Err("Unknown Scene asset kind");
        }
        let mut model = json!({"ref":reference,"kind":kind,"data":data,"parent":parent,
            "imageStates":image_states(kind)});
        if let Some(metadata) = metadata.as_object() {
            for (k, v) in metadata {
                model[k] = v.clone();
            }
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
        self.models.insert(reference.clone(), model);
        if let Some(events) = data["events"].as_array() {
            for event in events {
                if event["type"] == "show" {
                    if kind != "toggle button" || !event["asset"].is_object() {
                        return Err("Invalid show event");
                    }
                    let a = &event["asset"];
                    if !a["critical"].is_boolean() || !a["prefetch"].is_boolean() {
                        return Err("Invalid nested asset loading flags");
                    }
                    let kind = a["group"].as_str().ok_or("Invalid nested asset kind")?;
                    let name = a["name"].as_str().ok_or("Invalid nested asset name")?;
                    let child = if kind == "animation" {
                        format!("animation.{name}")
                    } else {
                        format!("ui.{kind}.{name}")
                    };
                    self.register(
                        child,
                        kind,
                        &a["data"],
                        Some(&reference),
                        depth + 1,
                        json!({"layer":a["layer"],"critical":a["critical"],"prefetch":a["prefetch"]}),
                    )?;
                }
            }
        }
        Ok(())
    }
    fn groups(&mut self, scene: &Value) -> Result<(), &'static str> {
        if let Some(groups) = scene["scroll_groups"].as_object() {
            for (name, data) in groups {
                if ["px", "py", "width", "height"]
                    .iter()
                    .any(|k| number(&data[k]).is_none())
                    || !number(&data["width"]).is_some_and(|v| (1.0..=7680.0).contains(&v))
                    || !number(&data["height"]).is_some_and(|v| (1.0..=4320.0).contains(&v))
                    || !data["scroll_x"].is_boolean()
                    || !data["scroll_y"].is_boolean()
                {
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
    fn order(&mut self, scene: &Value) -> Result<(), &'static str> {
        let mut seen = BTreeSet::new();
        for reference in scene["asset_order"]
            .as_array()
            .ok_or("Invalid asset order")?
        {
            let reference = reference.as_str().ok_or("Invalid asset order")?;
            if !self.models.contains_key(reference) || !seen.insert(reference.to_owned()) {
                return Err("Invalid asset order");
            }
            self.order.push(reference.to_owned());
        }
        let mut children: Vec<_> = self
            .models
            .values()
            .filter(|m| !m["parent"].is_null())
            .collect();
        children.sort_by(|a, b| {
            number(&a["layer"])
                .unwrap_or(-1.0)
                .total_cmp(&number(&b["layer"]).unwrap_or(-1.0))
        });
        let mut layers = BTreeSet::new();
        for child in children {
            let layer = child["layer"]
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|v| *v <= self.order.len())
                .ok_or("Invalid child layer")?;
            if !layers.insert(layer) {
                return Err("Invalid child layer");
            }
            self.order.insert(
                layer,
                child["ref"]
                    .as_str()
                    .ok_or("Invalid child reference")?
                    .to_owned(),
            );
        }
        Ok(())
    }
    pub(super) fn prepare(scene: &Value) -> Result<Self, &'static str> {
        let mut state = Self::default();
        if !scene["assets"]["bgm"].is_object() {
            return Err("Invalid Scene BGM registry");
        }
        for (kind, values) in scene["assets"]["ui"]
            .as_object()
            .ok_or("Invalid Scene UI")?
        {
            for (name, data) in values.as_object().ok_or("Invalid Scene asset collection")? {
                state.register(
                    format!("ui.{kind}.{name}"),
                    kind,
                    data,
                    None,
                    0,
                    Value::Null,
                )?;
            }
        }
        for (name, data) in scene["assets"]["animation"]
            .as_object()
            .ok_or("Invalid Scene animations")?
        {
            state.register(
                format!("animation.{name}"),
                "animation",
                data,
                None,
                0,
                Value::Null,
            )?;
        }
        state.groups(scene)?;
        state.validate_events(scene)?;
        state.validate_exclusive_toggles()?;
        state.order(scene)?;
        if let Some(background) = scene["assets"]["background"]
            .get("main")
            .filter(|v| !v.is_null())
        {
            state.register(
                "background.main".into(),
                "background",
                background,
                None,
                0,
                Value::Null,
            )?;
        }
        Ok(state)
    }

    fn validate_exclusive_toggles(&self) -> Result<(), &'static str> {
        let mut exclusive = BTreeMap::<&str, (usize, usize)>::new();
        for model in self
            .models
            .values()
            .filter(|m| m["kind"] == "toggle button")
        {
            if let Some(group) = model["data"]["group"].as_str().filter(|s| !s.is_empty()) {
                if !model["parent"].is_null() {
                    return Err("Exclusive child toggle is invalid");
                }
                let (members, enabled) = exclusive.entry(group).or_default();
                *members += 1;
                *enabled += usize::from(model["on"] == true);
            }
        }
        if exclusive
            .values()
            .any(|&(members, enabled)| members < 2 || enabled != 1)
        {
            return Err("Invalid exclusive toggle defaults");
        }
        Ok(())
    }
}
