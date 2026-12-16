use super::{
    View,
    prepare::{report_readiness, scheduled_files},
};
use crate::serialization::value::Outcome;
use scene_logic::document::{EffectBindingError, resolve_attached_effect, scroll_commands};
use scene_logic::loading::{Priority, Stage};
use scene_logic::scroll::apply_group_commands;
use scene_logic::visibility::Visibility;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

struct TogglePlan {
    output: Value,
    changes: Vec<(String, bool)>,
}

impl View {
    pub(super) fn validate_events(
        &self,
        sound_effects: &BTreeMap<String, Value>,
    ) -> Result<(), &'static str> {
        let groups = self
            .groups
            .keys()
            .map(|name| (name.as_str(), false))
            .collect();
        for (reference, model) in &self.models {
            let mut shown = BTreeSet::new();
            resolve_attached_effect(&model["data"], |name| sound_effects.get(name)).map_err(
                |error| match error {
                    EffectBindingError::InvalidName => "Invalid Scene SE",
                    EffectBindingError::UnknownName(_) => "Unknown Scene SE",
                },
            )?;
            if model["kind"] == "button" {
                let commands =
                    scroll_commands(&model["data"]).map_err(|_| "Invalid button scroll event")?;
                apply_group_commands(
                    &groups,
                    &mut BTreeMap::new(),
                    model["group"].as_str(),
                    &commands,
                )
                .map_err(|_| "Invalid button scroll event")?;
                continue;
            }
            if let Some(events) = model["data"]["events"].as_array() {
                for event in events {
                    let kind = event["type"].as_str().unwrap_or_default();
                    let group = event["group"].as_str().unwrap_or_default();
                    match model["kind"].as_str() {
                        Some("toggle button") => match kind {
                            "hide" | "show_existing" => {
                                let invalid = if kind == "hide" {
                                    "Invalid toggle hide target"
                                } else {
                                    "Invalid toggle show_existing target"
                                };
                                let target = event["target"].as_str().ok_or(invalid)?;
                                let model = self.models.get(target).ok_or(invalid)?;
                                if !model["parent"].is_null() || target == reference {
                                    return Err(invalid);
                                }
                                if kind == "show_existing"
                                    && (model["kind"] == "background"
                                        || event.as_object().is_none_or(|fields| fields.len() != 2)
                                        || !shown.insert(target))
                                {
                                    return Err(invalid);
                                }
                            }
                            "show_scroll_group" => {
                                if !self.groups.contains_key(group) || model["group"] == group {
                                    return Err("Invalid toggle scroll event");
                                }
                            }
                            "show" => {}
                            _ => return Err("Invalid toggle event"),
                        },
                        _ => return Err("Events require a button"),
                    }
                }
            }
        }
        self.visibility()?;
        Ok(())
    }
    pub(super) fn events(&mut self, events: &Value) -> Result<(), &'static str> {
        let button = json!({"events": events});
        let changes = self.scroll_event_changes(&button, None)?;
        self.overrides.extend(changes);
        Ok(())
    }

    pub(super) fn button_events(&mut self, reference: &str) -> Result<(), &'static str> {
        let model = self
            .models
            .get(reference)
            .filter(|model| model["kind"] == "button")
            .ok_or("Unknown Scene button")?;
        let changes = self.scroll_event_changes(&model["data"], model["group"].as_str())?;
        self.overrides.extend(changes);
        Ok(())
    }

    fn scroll_event_changes(
        &self,
        button: &Value,
        source_group: Option<&str>,
    ) -> Result<BTreeMap<String, bool>, &'static str> {
        let commands = scroll_commands(button).map_err(|_| "Invalid scroll event")?;
        if commands.is_empty() {
            return Ok(BTreeMap::new());
        }
        self.with_visibility_graph(|graph, overrides| {
            let mut pending = BTreeMap::new();
            let visibility = graph.visibility(&graph.initial_on(), overrides);
            apply_group_commands(&visibility.groups, &mut pending, source_group, &commands)
                .map_err(|_| "Invalid scroll event")?;
            Ok(pending
                .into_iter()
                .map(|(group, open)| (group.to_owned(), open))
                .collect())
        })
    }

    fn proposed_toggle(
        &self,
        reference: &str,
        ready: Option<&Value>,
        scene: Option<&Value>,
    ) -> Result<TogglePlan, &'static str> {
        let (reference, model) = self
            .models
            .get_key_value(reference)
            .ok_or("Toggle unavailable")?;
        self.with_visibility_graph(|graph, overrides| {
            let current = graph.initial_on();
            let before = graph.visibility(&current, overrides);
            let on = graph
                .propose_toggle(reference, model["enabled"] != false, &current, &before)
                .map_err(|_| "Toggle unavailable")?;
            let after = graph.visibility(&on, overrides);
            let plan = self.toggle_plan_for(&before, &after, ready, scene)?;
            let changes = if ready.is_some() && plan["ready"] == true {
                current
                    .symmetric_difference(&on)
                    .map(|name| ((*name).to_owned(), on.contains(name)))
                    .collect()
            } else {
                Vec::new()
            };
            Ok(TogglePlan {
                output: plan,
                changes,
            })
        })
    }

    pub(super) fn toggle_plan(&self, reference: &str, scene: Option<&Value>) -> Outcome {
        self.proposed_toggle(reference, None, scene)
            .map(|plan| plan.output)
    }

    fn toggle_plan_for(
        &self,
        before: &Visibility<'_>,
        after: &Visibility<'_>,
        ready: Option<&Value>,
        scene: Option<&Value>,
    ) -> Outcome {
        let priorities = self
            .models
            .iter()
            .map(|(reference, model)| {
                let priority = if model["critical"] == true {
                    Priority::Required
                } else {
                    Priority::OnDemand
                };
                (reference.as_str(), priority)
            })
            .collect();
        let (plan, ticket) = self.binding_plan(
            Stage::Toggle,
            &BTreeSet::new(),
            &after.nodes,
            &before.nodes,
            None,
            priorities,
        )?;
        let pending: Vec<_> = plan
            .resources()
            .iter()
            .filter_map(|(&reference, resource)| {
                (resource.priority() == Priority::Required).then_some(reference)
            })
            .collect();
        if let Some(ready) = ready {
            return report_readiness(plan, ticket, &pending, ready);
        }
        if let Some(scene) = scene {
            let files = scheduled_files(
                scene,
                &ticket,
                Stage::Toggle,
                &after.nodes,
                &before.nodes,
                None,
            )?;
            return Ok(json!({"required":pending,"declaredFiles":files}));
        }
        Ok(json!(pending))
    }

    pub(super) fn toggle(&mut self, reference: &str, ready: &Value) -> Outcome {
        let plan = self.proposed_toggle(reference, Some(ready), None)?;
        if plan.output["ready"] != true {
            return Ok(plan.output);
        }
        for (name, on) in plan.changes {
            self.models.get_mut(&name).expect("existing toggle")["on"] = json!(on);
        }
        Ok(self.models[reference]["on"].clone())
    }
}
