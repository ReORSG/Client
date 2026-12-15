use super::{Outcome, animation_source::list};
use scene_logic::export::{ExportDocument, WidgetSourceError};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub const FIELDS: [(&str, &str); 6] = [
    ("positionx", "x"),
    ("positiony", "y"),
    ("scalex", "sx"),
    ("scaley", "sy"),
    ("rotation", "rotation"),
    ("opacity", "opacity"),
];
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

fn frames(track: &Value) -> Result<Vec<Value>, &'static str> {
    let mut frames = Vec::new();
    for raw in list(&track["actionframelist"])? {
        let frame = raw["frameid"].as_f64().unwrap_or(0.0);
        let mut value =
            json!({"frameid":frame,"tweenType":raw["tweenType"].as_f64().unwrap_or(0.0)});
        for (key, _) in FIELDS {
            if let Some(field) = raw.get(key) {
                value[key] = field.clone();
            }
        }
        if let Some(visible) = raw.get("visible") {
            value["visible"] = json!(
                visible == true
                    || visible == 1
                    || matches!(visible.as_str(), Some("True" | "true" | "1"))
            );
        }
        frames.push(value);
    }
    frames.sort_by(|a, b| {
        a["frameid"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&b["frameid"].as_f64().unwrap_or_default())
    });
    Ok(frames)
}

fn action_error(error: WidgetSourceError) -> &'static str {
    match error {
        WidgetSourceError::Field("actionlist") | WidgetSourceError::MissingAction => {
            "Missing or duplicate UI action"
        }
        WidgetSourceError::Field("unittime") => "Invalid widget unittime",
        WidgetSourceError::Field("opacity") => "Invalid widget opacity",
        WidgetSourceError::Field("visible" | "loop") => "Invalid widget visibility",
        WidgetSourceError::Field("frameid") | WidgetSourceError::Pose(_) => {
            "Invalid widget keyframe"
        }
        WidgetSourceError::InvalidTrackTarget => "Missing or ambiguous widget track",
        WidgetSourceError::DuplicateTrack => "Duplicate widget track",
        _ => "Invalid widget action",
    }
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
    for raw in list(&root["animation"]["actionlist"])? {
        let name = raw["name"]
            .as_str()
            .ok_or("Missing or duplicate UI action")?;
        let action = model.action(&document, name).map_err(action_error)?;
        let mut tracks = Vec::new();
        for track in list(&raw["actionnodelist"])? {
            // The shared action validates unique targets. Retain authored track
            // order and original tween codes in the existing browser model.
            let node = identifiers(track, true)
                .iter()
                .filter_map(|id| ids.get(id))
                .flatten()
                .next()
                .ok_or("Missing widget track")?;
            tracks.push(json!([node, frames(track)?]));
        }
        actions.push(json!([name,{"duration":action.duration,"unit":action.unit,
            "loop":action.looping,"tracks":tracks}]));
    }
    Ok(json!({"tree":0,"nodes":nodes,"actions":actions,"width":width,"height":height}))
}
