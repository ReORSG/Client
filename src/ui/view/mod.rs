mod actions;
mod drawing;
mod prepare;

use crate::serialization::value::{Outcome, number};
use scene_logic::animation::AnimationClock;
use scene_logic::scroll::ScrollViewport;
use scene_logic::transition::Ticket;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn group_viewport(group: &Value) -> Option<ScrollViewport> {
    ScrollViewport::new(
        [number(&group["px"])?, number(&group["py"])?],
        [number(&group["width"])?, number(&group["height"])?],
        [group["scroll_x"].as_bool()?, group["scroll_y"].as_bool()?],
    )
}

#[derive(Default)]
pub struct View {
    scene_name: String,
    models: BTreeMap<String, Value>,
    groups: BTreeMap<String, Value>,
    overrides: BTreeMap<String, bool>,
    order: Vec<String>,
    animation_clock: Option<AnimationClock>,
    preparation_ticket: Option<Ticket>,
}
impl View {
    pub(crate) fn bind_ticket(&mut self, ticket: &Ticket) -> Result<(), &'static str> {
        if self.preparation_ticket.is_some() || self.scene_name != ticket.scene().as_str() {
            return Err("Invalid Scene preparation ticket");
        }
        self.preparation_ticket = Some(ticket.clone());
        Ok(())
    }

    pub fn validate_definition(scene: &Value) -> Result<(), &'static str> {
        Self::prepare(scene).map(drop)
    }

    pub fn scene_critical_bindings(scene: &super::scene::Scene) -> Result<Value, String> {
        let scene = serde_json::to_value(scene).map_err(|error| error.to_string())?;
        Self::critical_bindings(&scene).map_err(str::to_owned)
    }

    pub fn critical_bindings(scene: &Value) -> Outcome {
        let view = Self::prepare(scene)?;
        let critical = scene["critical"]
            .as_array()
            .ok_or("Invalid Scene critical references")?;
        let mut bindings = Vec::with_capacity(critical.len());
        for reference in critical {
            let reference = reference
                .as_str()
                .ok_or("Invalid Scene critical reference")?;
            let binding = if let Some(model) = view.models.get(reference) {
                json!({
                    "ref": reference,
                    "model": {"kind": model["kind"], "data": model["data"], "imageStates": model["imageStates"]},
                })
            } else {
                let source = reference
                    .split_once('.')
                    .map(|(kind, name)| &scene["assets"][kind][name]);
                json!({"ref": reference, "source": source})
            };
            bindings.push(binding);
        }
        Ok(Value::Array(bindings))
    }

    pub fn initial_progress_asset_paths(scene: &Value) -> Outcome {
        use super::scene::{collect_placed_dictionary_paths, select_bgm};

        let view = Self::prepare(scene)?;
        let visibility = view.visibility()?;
        let mut paths = BTreeSet::new();
        let critical = scene["critical"]
            .as_array()
            .ok_or("Invalid Scene critical references")?;
        let selected = select_bgm(&scene["assets"]["bgm"], None)?;
        let references = prepare::required_references(
            critical.iter().filter_map(Value::as_str),
            Some(&visibility),
            selected.as_str(),
        );
        for reference in references {
            if let Some(model) = view.models.get(reference) {
                collect_placed_dictionary_paths(&model["data"], &mut paths);
            } else if let Some((kind @ ("bgm" | "se"), name)) = reference.split_once('.') {
                collect_placed_dictionary_paths(&scene["assets"][kind][name], &mut paths);
            }
        }
        Ok(json!(paths))
    }

    pub fn snapshot(&self) -> Value {
        json!({"models":self.models.iter().collect::<Vec<_>>(),"groups":self.groups.iter().collect::<Vec<_>>(),"order":self.order,"overrides":self.overrides})
    }
    fn visibility(&self) -> Outcome {
        self.visibility_for(&self.models)
    }
    fn visibility_for(&self, models: &BTreeMap<String, Value>) -> Outcome {
        super::visibility::evaluate(
            &json!({"models":models,"groups":self.groups.keys().collect::<Vec<_>>(),"overrides":self.overrides}),
        )
    }
    pub fn call(&mut self, method: &str, a: &Value) -> Outcome {
        let reference = a[0].as_str().unwrap_or_default();
        match method {
            "initialize" => {
                *self = Self::prepare(&a[0])?;
                Ok(self.snapshot())
            }
            "snapshot" => Ok(self.snapshot()),
            "criticalBindings" => Self::critical_bindings(&a[0]),
            "visibility" => self.visibility(),
            "loadPlan" => self.load_plan(&a[0], &a[1], a[2] == true, a[3] == true, a.get(4)),
            "events" => {
                self.events(&a[0])?;
                Ok(Value::Null)
            }
            "togglePlan" => self.toggle_plan(reference),
            "toggle" => self.toggle(reference, a.get(1).unwrap_or(&Value::Array(Vec::new()))),
            "scroll" => {
                let x = number(&a[1]).ok_or("Invalid scroll request")?;
                let y = number(&a[2]).ok_or("Invalid scroll request")?;
                let g = self
                    .groups
                    .get_mut(reference)
                    .ok_or("Invalid scroll request")?;
                let view = group_viewport(g).ok_or("Invalid scroll group")?;
                let [x, y] = view
                    .position([x, y])
                    .ok_or("Invalid scroll request")?
                    .offset();
                if view.axes[0] {
                    g["x"] = json!(x);
                }
                if view.axes[1] {
                    g["y"] = json!(y);
                }
                Ok(Value::Null)
            }
            "enable" => {
                let model = self
                    .models
                    .get_mut(reference)
                    .ok_or("Invalid button enable request")?;
                if !a[1].is_boolean()
                    || !matches!(model["kind"].as_str(), Some("button" | "toggle button"))
                {
                    return Err("Invalid button enable request");
                }
                model["enabled"] = a[1].clone();
                Ok(Value::Null)
            }
            "sprite" => self.sprite(reference, &a[1]),
            "spriteNode" => self.sprite_node(reference, &a[1], &a[2]),
            "spriteNodes" => self.sprite_nodes(&a[0], &a[1]),
            "animationTime" => self.animation_time(reference, &a[1]),
            "animationForeground" => self.animation_foreground(&a[0], &a[1]),
            "scrollNode" => self.scroll_node(reference, &a[1]),
            "scrollNodes" => self.scroll_nodes(reference, &a[1]),
            _ => Err("Unknown Scene view operation"),
        }
    }
}
