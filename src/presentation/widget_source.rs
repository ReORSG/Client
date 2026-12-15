use super::{
    Outcome,
    animation_source::{list, num, object},
};
use scene_logic::export::{ExportDocument, WidgetSourceError};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const FIELDS: [(&str, &str); 6] = [
    ("positionx", "x"),
    ("positiony", "y"),
    ("scalex", "sx"),
    ("scaley", "sy"),
    ("rotation", "rotation"),
    ("opacity", "opacity"),
];
fn visible(v: Option<&Value>, fallback: bool) -> Result<bool, &'static str> {
    match v {
        None => Ok(fallback),
        Some(Value::Bool(v)) => Ok(*v),
        Some(v) if v == 1 => Ok(true),
        Some(v) if v == 0 => Ok(false),
        Some(Value::String(v)) if ["True", "true", "1"].contains(&v.as_str()) => Ok(true),
        Some(Value::String(v)) if ["False", "false", "0"].contains(&v.as_str()) => Ok(false),
        _ => Err("Invalid widget visibility"),
    }
}
fn identifiers(v: &Value, track: bool) -> Vec<String> {
    let text = |v: &Value| {
        v.as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string())
    };
    let mut ids = Vec::new();
    if let Some(name) = v.get("name") {
        let id = text(name);
        if !id.is_empty() {
            ids.push(id);
        }
    }
    if let Some(tag) = v.get(if track { "ActionTag" } else { "actiontag" }) {
        ids.push(format!("tag:{}", text(tag)));
    }
    ids
}
fn authored_nodes(root: &Value) -> Vec<(&Value, Option<usize>)> {
    let mut pending = vec![(root, None)];
    let mut authored = Vec::new();
    while let Some((value, parent)) = pending.pop() {
        let index = authored.len();
        authored.push((value, parent));
        if let Some(children) = value["children"].as_array() {
            pending.extend(children.iter().rev().map(|child| (child, Some(index))));
        }
    }
    authored
}

fn frames(t: &Value, duration: &mut f64) -> Result<Vec<Value>, &'static str> {
    let mut frames = Vec::new();
    let mut seen = BTreeSet::new();
    for f in list(&t["actionframelist"])? {
        object(f)?;
        let frame = num(f.get("frameid"), 0.0)?;
        if !(0.0..=9_007_199_254_740_991.0).contains(&frame)
            || frame.fract() != 0.0
            || !seen.insert(frame as u64)
        {
            return Err("Invalid widget keyframe");
        }
        let mut v = json!({"frameid":frame,"tweenType":num(f.get("tweenType"),0.0)?});
        for (key, _) in FIELDS {
            if let Some(value) = f.get(key) {
                v[key] = json!(num(Some(value), 0.0)?);
            }
        }
        if let Some(opacity) = v.get("opacity")
            && !(0.0..=255.0).contains(&num(Some(opacity), 0.0)?)
        {
            return Err("Invalid widget opacity");
        }
        if f.get("visible").is_some() {
            v["visible"] = json!(visible(f.get("visible"), true)?);
        }
        *duration = duration.max(frame + 1.0);
        frames.push(v);
    }
    frames.sort_by(|a, b| {
        a["frameid"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&b["frameid"].as_f64().unwrap_or_default())
    });
    Ok(frames)
}
pub fn parse(root: &Value) -> Outcome {
    let encoded = serde_json::to_vec(root).map_err(|_| "Invalid widget document")?;
    let document =
        ExportDocument::parse(&encoded, encoded.len()).map_err(|_| "Invalid widget document")?;
    let model = document.widget_model().map_err(|error| match error {
        WidgetSourceError::Field("classname") => "Unsupported widget",
        WidgetSourceError::Field("design size") => "Invalid widget design size",
        WidgetSourceError::Field("bounds or opacity") => "Invalid widget bounds or opacity",
        WidgetSourceError::Field("visible") => "Invalid widget visibility",
        _ => "Invalid widget document",
    })?;
    let [width, height] = model.layout;
    let mut ids: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    // Shared bindings retain authored preorder even though child draw order
    // is sorted by Z. Keep the original options in the browser-facing model.
    let nodes: Vec<_> = authored_nodes(&root["widgetTree"])
        .into_iter()
        .zip(&model.nodes)
        .enumerate()
        .map(|(index, ((raw, parent), node))| {
            let options = raw.get("options").filter(|value| !value.is_null());
            for id in identifiers(&raw["options"], false) {
                ids.entry(id).or_default().push(index);
            }
            let base = node.state;
            json!({
                "parent":parent, "options":options.cloned().unwrap_or_else(|| json!({})),
                "kind":raw["classname"], "children":node.children, "image":node.image,
                "width":node.size[0], "height":node.size[1], "ax":node.anchor[0], "ay":node.anchor[1],
                "z":raw["options"]["ZOrder"].as_f64().unwrap_or(0.0),
                "percent":raw["options"]["percent"].as_f64().unwrap_or(100.0),
                "base":{"x":base.position[0],"y":base.position[1],"sx":base.scale[0],"sy":base.scale[1],
                        "rotation":base.rotation_degrees,"opacity":base.opacity,"visible":base.visible}
            })
        })
        .collect();
    let mut actions = Vec::new();
    let mut names = BTreeSet::new();
    for raw in list(&root["animation"]["actionlist"])? {
        object(raw)?;
        let name = raw["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("Missing or duplicate UI action")?;
        if !names.insert(name) {
            return Err("Missing or duplicate UI action");
        }
        let unit = num(raw.get("unittime"), 1.0 / 60.0)?;
        if !(1.0 / 240.0..=60.0).contains(&unit) {
            return Err("Invalid widget unittime");
        }
        let mut duration = 1.0;
        let mut tracks = Vec::new();
        let mut seen = BTreeSet::new();
        for t in list(&raw["actionnodelist"])? {
            object(t)?;
            let mut matches = BTreeSet::new();
            for id in identifiers(t, true) {
                if let Some(nodes) = ids.get(&id) {
                    matches.extend(nodes.iter().copied());
                }
            }
            if matches.len() != 1 {
                return Err("Missing or ambiguous widget track");
            }
            let node = *matches.first().ok_or("Missing widget track")?;
            if !seen.insert(node) {
                return Err("Duplicate widget track");
            }
            tracks.push(json!([node, frames(t, &mut duration)?]));
        }
        actions.push(json!([name,{"duration":duration,"unit":unit,"loop":visible(raw.get("loop").filter(|v|!v.is_null()),false)?,"tracks":tracks}]));
    }
    Ok(json!({"tree":0,"nodes":nodes,"actions":actions,"width":width,"height":height}))
}
