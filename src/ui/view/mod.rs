mod actions;
mod drawing;
mod prepare;

use crate::serialization::value::{Outcome, number};
use scene_logic::animation::AnimationClock;
use scene_logic::document::SceneDocument;
use scene_logic::scroll::ScrollViewport;
use scene_logic::transition::Ticket;
use scene_logic::visibility::{Graph, Visibility};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

struct SceneScrollGroup {
    data: Value,
    viewport: ScrollViewport,
}

#[derive(Default)]
pub struct View {
    scene_name: String,
    document: Option<SceneDocument>,
    visible: Value,
    models: BTreeMap<String, Value>,
    effects: BTreeMap<String, String>,
    groups: BTreeMap<String, SceneScrollGroup>,
    overrides: BTreeMap<String, bool>,
    order: Vec<String>,
    animation_clock: Option<AnimationClock>,
    preparation_ticket: Option<Ticket>,
}
impl View {
    #[cfg(target_arch = "wasm32")]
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

    pub fn snapshot(&self) -> Value {
        let groups: Vec<_> = self
            .groups
            .iter()
            .map(|(name, group)| (name, &group.data))
            .collect();
        json!({"models":self.models.iter().collect::<Vec<_>>(),"groups":groups,"order":self.order,"overrides":self.overrides})
    }
    fn visibility(&self) -> Outcome {
        Ok(if self.visible.is_null() {
            json!({"visible":[],"groupVisibility":[]})
        } else {
            self.visible.clone()
        })
    }
    fn visibility_value(&self, visibility: &Visibility<'_>) -> Value {
        let nodes: Vec<_> = self
            .models
            .keys()
            .map(|name| (name, visibility.nodes.contains(name.as_str())))
            .collect();
        json!({"visible":nodes,"groupVisibility":visibility.groups.iter().collect::<Vec<_>>()})
    }
    fn with_visibility_graph<T>(
        &self,
        operation: impl FnOnce(
            &Graph<'_>,
            &BTreeSet<&str>,
            &BTreeMap<&str, bool>,
        ) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let document = self.document.as_ref().ok_or("Invalid Scene document")?;
        let layout = document
            .layout()
            .map_err(|_| "Invalid Scene asset layout")?;
        let graph = document.visibility_graph(&layout).map_err(|error| {
            use scene_logic::{document::DocumentVisibilityError, visibility::GraphError};
            match error {
                DocumentVisibilityError::Graph(GraphError::InvalidExclusiveGroup(_)) => {
                    "Invalid exclusive toggle defaults"
                }
                _ => "Invalid Scene visibility graph",
            }
        })?;
        // The authored graph is immutable. Toggle choices and group overrides belong to this visit.
        let on = self
            .models
            .iter()
            .filter(|(_, model)| model["on"] == true)
            .map(|(name, _)| name.as_str())
            .collect();
        let overrides = self
            .overrides
            .iter()
            .map(|(name, &open)| (name.as_str(), open))
            .collect();
        operation(&graph, &on, &overrides)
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
            "buttonEvents" => {
                self.button_events(reference)?;
                Ok(Value::Null)
            }
            "togglePlan" => self.toggle_plan(reference, a.get(1)),
            "toggle" => self.toggle(reference, a.get(1).unwrap_or(&Value::Array(Vec::new()))),
            "scroll" => {
                let x = number(&a[1]).ok_or("Invalid scroll request")?;
                let y = number(&a[2]).ok_or("Invalid scroll request")?;
                let g = self
                    .groups
                    .get_mut(reference)
                    .ok_or("Invalid scroll request")?;
                let view = g.viewport;
                let [x, y] = view
                    .position([x, y])
                    .ok_or("Invalid scroll request")?
                    .offset();
                if view.axes[0] {
                    g.data["x"] = json!(x);
                }
                if view.axes[1] {
                    g.data["y"] = json!(y);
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
            "frameNodes" => self.frame_nodes(&a[0], &a[1]),
            "effectReference" => Ok(self
                .effect_reference(reference)
                .map_or(Value::Null, |effect| json!(effect.as_str()))),
            "animationTime" => self.animation_time(reference, &a[1]),
            "animationForeground" => self.animation_foreground(&a[0], &a[1]),
            "scrollNode" => self.scroll_node(reference, &a[1]),
            "scrollNodes" => self.scroll_nodes(reference, &a[1], &a[2]),
            _ => Err("Unknown Scene view operation"),
        }
    }
}
