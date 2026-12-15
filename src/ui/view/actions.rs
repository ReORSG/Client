use super::{
    View,
    prepare::{report_readiness, visible_references},
};
use crate::serialization::value::Outcome;
use scene_logic::loading::{Priority, Stage};
use scene_logic::scroll::{GroupCommand, apply_group_commands};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn scroll_commands(events: &Value) -> Result<Vec<(&str, GroupCommand)>, &'static str> {
    events
        .as_array()
        .ok_or("Invalid scroll events")?
        .iter()
        .map(|event| {
            let group = event["group"].as_str().ok_or("Invalid scroll event")?;
            let command = match event["type"].as_str() {
                Some("show_scroll_group") => GroupCommand::Show,
                Some("hide_scroll_group") => GroupCommand::Hide,
                Some("toggle_scroll_group") => GroupCommand::Toggle,
                _ => return Err("Unsupported button event"),
            };
            Ok((group, command))
        })
        .collect()
}

impl View {
    pub(super) fn validate_events(&self, scene: &Value) -> Result<(), &'static str> {
        let groups = self
            .groups
            .keys()
            .map(|name| (name.as_str(), false))
            .collect();
        for (reference, model) in &self.models {
            let mut shown = BTreeSet::new();
            if let Some(se) = model["data"]["se"].as_str().filter(|s| !s.is_empty())
                && scene["assets"]["se"].get(se).is_none()
            {
                return Err("Unknown Scene SE");
            }
            if let Some(events) = model["data"]["events"].as_array() {
                if model["kind"] == "button" {
                    let commands = scroll_commands(&model["data"]["events"])
                        .map_err(|_| "Invalid button scroll event")?;
                    apply_group_commands(
                        &groups,
                        &mut BTreeMap::new(),
                        model["group"].as_str(),
                        &commands,
                    )
                    .map_err(|_| "Invalid button scroll event")?;
                    continue;
                }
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
        let visibility = self.visibility()?;
        let pairs: Vec<(String, bool)> =
            serde_json::from_value(visibility["groupVisibility"].clone())
                .map_err(|_| "Invalid group visibility")?;
        let groups = pairs
            .iter()
            .map(|(name, visible)| (name.as_str(), *visible))
            .collect();
        let mut pending = BTreeMap::new();
        apply_group_commands(&groups, &mut pending, None, &scroll_commands(events)?)
            .map_err(|_| "Invalid scroll event")?;
        self.overrides.extend(
            pending
                .into_iter()
                .map(|(group, value)| (group.to_owned(), value)),
        );
        Ok(())
    }
    fn proposed_toggle(&self, reference: &str) -> Result<BTreeMap<String, Value>, &'static str> {
        let model = self.models.get(reference).ok_or("Toggle unavailable")?;
        let models = self
            .models
            .iter()
            .map(|(name, model)| (name.as_str(), model))
            .collect();
        let groups = self.groups.keys().map(String::as_str).collect();
        let overrides = self
            .overrides
            .iter()
            .map(|(name, on)| (name.as_str(), *on))
            .collect();
        crate::ui::visibility::with_graph(&models, groups, overrides, |graph, overrides| {
            let current = graph.initial_on();
            let visibility = graph.visibility(&current, overrides);
            let next = graph
                .propose_toggle(reference, model["enabled"] != false, &current, &visibility)
                .map_err(|_| "Toggle unavailable")?;
            let mut proposal = self.models.clone();
            for (name, model) in &mut proposal {
                if model["kind"] == "toggle button" {
                    model["on"] = json!(next.contains(name.as_str()));
                }
            }
            Ok(proposal)
        })
    }

    pub(super) fn toggle_plan(&self, reference: &str) -> Outcome {
        self.toggle_plan_for(&self.proposed_toggle(reference)?, None)
    }

    fn toggle_plan_for(
        &self,
        proposal: &BTreeMap<String, Value>,
        ready: Option<&Value>,
    ) -> Outcome {
        let before = self.visibility()?;
        let after = self.visibility_for(proposal)?;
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
            &visible_references(Some(&after)),
            &visible_references(Some(&before)),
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
        Ok(json!(pending))
    }

    pub(super) fn toggle(&mut self, reference: &str, ready: &Value) -> Outcome {
        let proposal = self.proposed_toggle(reference)?;
        if self.toggle_plan_for(&proposal, Some(ready))?["ready"] != true {
            return Err("Stale toggle activation");
        }
        self.models = proposal;
        Ok(self.models[reference]["on"].clone())
    }
}
