use super::View;
use crate::serialization::value::Outcome;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

impl View {
    pub(super) fn validate_events(&self, scene: &Value) -> Result<(), &'static str> {
        for (reference, model) in &self.models {
            let mut seen = BTreeSet::new();
            let mut shown = BTreeSet::new();
            if let Some(se) = model["data"]["se"].as_str().filter(|s| !s.is_empty())
                && scene["assets"]["se"].get(se).is_none()
            {
                return Err("Unknown Scene SE");
            }
            if let Some(events) = model["data"]["events"].as_array() {
                for event in events {
                    let kind = event["type"].as_str().unwrap_or_default();
                    let group = event["group"].as_str().unwrap_or_default();
                    match model["kind"].as_str() {
                        Some("button") => {
                            if ![
                                "show_scroll_group",
                                "hide_scroll_group",
                                "toggle_scroll_group",
                            ]
                            .contains(&kind)
                                || !self.groups.contains_key(group)
                                || !seen.insert(group)
                                || (model["group"] == group && kind != "hide_scroll_group")
                            {
                                return Err("Invalid button scroll event");
                            }
                        }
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
        let groups: std::collections::BTreeMap<String, bool> = pairs.into_iter().collect();
        let mut pending = self.overrides.clone();
        let mut seen = BTreeSet::new();
        for event in events.as_array().ok_or("Invalid scroll events")? {
            let group = event["group"].as_str().ok_or("Invalid scroll event")?;
            if !self.groups.contains_key(group) || !seen.insert(group) {
                return Err("Invalid scroll event");
            }
            let value = match event["type"].as_str() {
                Some("show_scroll_group") => true,
                Some("hide_scroll_group") => false,
                Some("toggle_scroll_group") => !pending
                    .get(group)
                    .or_else(|| groups.get(group))
                    .copied()
                    .unwrap_or(false),
                _ => return Err("Unsupported button event"),
            };
            pending.insert(group.to_owned(), value);
        }
        self.overrides = pending;
        Ok(())
    }
    fn proposed_toggle(
        &self,
        reference: &str,
        before: &Value,
    ) -> Result<BTreeMap<String, Value>, &'static str> {
        let model = self.models.get(reference).ok_or("Toggle unavailable")?;
        if model["kind"] != "toggle button"
            || model["enabled"] == false
            || !before["visible"].as_array().is_some_and(|nodes| {
                nodes
                    .iter()
                    .any(|entry| entry[0] == reference && entry[1] == true)
            })
        {
            return Err("Toggle unavailable");
        }
        let mut proposal = self.models.clone();
        if let Some(group) = model["data"]["group"].as_str().filter(|s| !s.is_empty()) {
            for (name, other) in &mut proposal {
                if other["kind"] == "toggle button" && other["data"]["group"] == group {
                    other["on"] = json!(name == reference);
                }
            }
        } else {
            proposal.get_mut(reference).ok_or("Toggle unavailable")?["on"] =
                json!(model["on"] != true);
        }
        Ok(proposal)
    }

    pub(super) fn toggle_plan(&self, reference: &str) -> Outcome {
        let before = self.visibility()?;
        let proposal = self.proposed_toggle(reference, &before)?;
        let after = self.visibility_for(&proposal)?;
        let visible_refs = |value: Value| -> Result<BTreeSet<String>, &'static str> {
            let entries = value["visible"].as_array().ok_or("Invalid visibility")?;
            entries
                .iter()
                .filter(|entry| entry[1] == true)
                .map(|entry| {
                    entry[0]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or("Invalid visibility reference")
                })
                .collect()
        };
        let before = visible_refs(before)?;
        let after = visible_refs(after)?;
        let pending: Vec<_> = after
            .difference(&before)
            .filter(|name| proposal[*name]["critical"] == true)
            .collect();
        Ok(json!(pending))
    }

    pub(super) fn toggle(&mut self, reference: &str) -> Outcome {
        let proposal = self.proposed_toggle(reference, &self.visibility()?)?;
        self.visibility_for(&proposal)?;
        self.models = proposal;
        Ok(self.models[reference]["on"].clone())
    }
}
