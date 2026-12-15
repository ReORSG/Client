use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Edges<'a> {
    children: Vec<&'a str>,
    hides: Vec<&'a str>,
    groups: Vec<&'a str>,
}

pub fn evaluate(input: &Value) -> Result<Value, &'static str> {
    let models = input["models"]
        .as_object()
        .ok_or("Invalid Scene visibility models")?;
    let mut edges: BTreeMap<&str, Edges<'_>> = BTreeMap::new();
    let mut targets = BTreeSet::new();
    let mut controlled = BTreeSet::new();
    for (name, model) in models {
        if let Some(parent) = model["parent"].as_str() {
            edges.entry(parent).or_default().children.push(name);
        }
        if model["kind"] != "toggle button" {
            continue;
        }
        let outgoing = edges.entry(name).or_default();
        for event in model["data"]["events"].as_array().into_iter().flatten() {
            match event["type"].as_str() {
                Some("show_existing" | "hide") => {
                    let target = event["target"]
                        .as_str()
                        .ok_or("Invalid visibility event target")?;
                    if event["type"] == "hide" {
                        outgoing.hides.push(target);
                    } else {
                        targets.insert(target);
                        outgoing.children.push(target);
                    }
                }
                Some("show_scroll_group") => {
                    let group = event["group"]
                        .as_str()
                        .ok_or("Invalid visibility event group")?;
                    controlled.insert(group);
                    outgoing.groups.push(group);
                }
                _ => {}
            }
        }
    }
    let roots: Vec<&str> = models
        .iter()
        .filter(|(name, model)| model["parent"].is_null() && !targets.contains(name.as_str()))
        .map(|(name, _)| name.as_str())
        .collect();
    let mut structural = BTreeSet::new();
    let mut pending = roots.clone();
    let mut hidden = BTreeSet::new();
    while let Some(name) = pending.pop() {
        if structural.insert(name)
            && models[name]["on"] == true
            && let Some(outgoing) = edges.get(name)
        {
            pending.extend(outgoing.children.iter().copied());
            hidden.extend(outgoing.hides.iter().copied());
        }
    }
    let mut groups = BTreeMap::new();
    for group in input["groups"]
        .as_array()
        .ok_or("Invalid Scene visibility groups")?
    {
        let name = group.as_str().ok_or("Invalid Scene group")?;
        let state = match input["overrides"].get(name) {
            Some(value) => value.as_bool().ok_or("Invalid Scene visibility override")?,
            None => !controlled.contains(name),
        };
        groups.insert(name, state);
    }

    let mut candidates: BTreeSet<_> = roots.into_iter().collect();
    let mut visible = BTreeSet::new();
    // An edge can only add visibility. A group without a reachable trigger stays closed.
    loop {
        let ready: Vec<_> = candidates
            .iter()
            .copied()
            .filter(|name| {
                !hidden.contains(name)
                    && models[*name]["group"]
                        .as_str()
                        .is_none_or(|group| groups.get(group) == Some(&true))
            })
            .collect();
        if ready.is_empty() {
            break;
        }
        for name in ready {
            candidates.remove(name);
            visible.insert(name);
            if models[name]["on"] == true
                && let Some(outgoing) = edges.get(name)
            {
                candidates.extend(
                    outgoing
                        .children
                        .iter()
                        .copied()
                        .filter(|child| !visible.contains(child)),
                );
                for group in &outgoing.groups {
                    if input["overrides"].get(group).is_none() {
                        groups.insert(group, true);
                    }
                }
            }
        }
    }

    let nodes: Vec<_> = models
        .keys()
        .map(|name| (name, visible.contains(name.as_str())))
        .collect();
    Ok(json!({"visible":nodes,"groupVisibility":groups.into_iter().collect::<Vec<_>>()}))
}
