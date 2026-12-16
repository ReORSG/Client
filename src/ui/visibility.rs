use scene_logic::document::button_opened_groups;
use scene_logic::visibility::{Graph, GraphError, Node, Toggle, ToggleEvent};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub fn evaluate(input: &Value) -> Result<Value, &'static str> {
    let models: BTreeMap<_, _> = input["models"]
        .as_object()
        .ok_or("Invalid Scene visibility models")?
        .iter()
        .map(|(name, model)| (name.as_str(), model))
        .collect();
    let groups = input["groups"]
        .as_array()
        .ok_or("Invalid Scene visibility groups")?
        .iter()
        .map(|group| group.as_str().ok_or("Invalid Scene group"))
        .collect::<Result<BTreeSet<_>, _>>()?;
    let mut overrides = BTreeMap::new();
    for &group in &groups {
        if let Some(value) = input["overrides"].get(group) {
            overrides.insert(
                group,
                value.as_bool().ok_or("Invalid Scene visibility override")?,
            );
        }
    }
    evaluate_models(&models, groups, overrides)
}

pub(super) fn evaluate_models<'a>(
    models: &BTreeMap<&'a str, &'a Value>,
    groups: BTreeSet<&'a str>,
    overrides: BTreeMap<&'a str, bool>,
) -> Result<Value, &'static str> {
    with_graph(models, groups, overrides, |graph, overrides| {
        let visibility = graph.visibility(&graph.initial_on(), overrides);
        let nodes: Vec<_> = models
            .keys()
            .map(|name| (name, visibility.nodes.contains(name)))
            .collect();
        Ok(
            json!({"visible":nodes,"groupVisibility":visibility.groups.into_iter().collect::<Vec<_>>()}),
        )
    })
}

pub(super) fn with_graph<'a, T>(
    models: &BTreeMap<&'a str, &'a Value>,
    groups: BTreeSet<&'a str>,
    mut overrides: BTreeMap<&'a str, bool>,
    operation: impl FnOnce(&Graph<'_>, &BTreeMap<&str, bool>) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let mut events = BTreeMap::new();
    let mut self_controlled = BTreeSet::new();
    let mut opened_elsewhere = BTreeSet::new();
    for (&name, model) in models
        .iter()
        .filter(|(_, model)| model["kind"] == "toggle button")
    {
        let mut outgoing = Vec::new();
        for event in model["data"]["events"].as_array().into_iter().flatten() {
            match event["type"].as_str() {
                Some("show_existing" | "hide") => {
                    let target = event["target"]
                        .as_str()
                        .ok_or("Invalid visibility event target")?;
                    outgoing.push(if event["type"] == "hide" {
                        ToggleEvent::Hide(target)
                    } else {
                        ToggleEvent::ShowExisting(target)
                    });
                }
                Some("show_scroll_group") => {
                    let group = event["group"]
                        .as_str()
                        .ok_or("Invalid visibility event group")?;
                    if model["group"].as_str() == Some(group) {
                        // A member cannot make itself reachable. Keep the standalone
                        // evaluator's closed initial state for such legacy graphs.
                        self_controlled.insert(group);
                    } else {
                        opened_elsewhere.insert(group);
                        outgoing.push(ToggleEvent::ShowGroup(group));
                    }
                }
                _ => {}
            }
        }
        events.insert(name, outgoing);
    }
    for &group in self_controlled.difference(&opened_elsewhere) {
        overrides.entry(group).or_insert(false);
    }
    let nodes = models
        .iter()
        .map(|(&name, model)| {
            (
                name,
                Node {
                    owner: model["parent"].as_str(),
                    scroll_group: model["group"].as_str(),
                    toggle: events.get(name).map(|events| Toggle {
                        initial_on: model["on"] == true,
                        exclusive_group: model["data"]["group"]
                            .as_str()
                            .filter(|group| !group.is_empty()),
                        events,
                    }),
                    background: model["kind"] == "background",
                },
            )
        })
        .collect();
    let mut graph = Graph::new(nodes, groups).map_err(|error| match error {
        GraphError::InvalidExclusiveGroup(_) => "Invalid exclusive toggle defaults",
        _ => "Invalid Scene visibility graph",
    })?;
    graph.close_button_opened_groups(
        models
            .values()
            .filter(|model| model["kind"] == "button")
            .flat_map(|model| button_opened_groups(&model["data"])),
    );
    operation(&graph, &overrides)
}
