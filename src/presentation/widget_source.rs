use super::{Outcome, animation_source::list};
use scene_logic::export::{ExportDocument, WidgetSourceError};
use scene_logic::widget::Keyframe;
use serde_json::{Value, json};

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

fn frame_value(key: &Keyframe, tween_type: f64) -> Value {
    let mut value = json!({"frameid":key.frame,"tweenType":tween_type});
    for (name, field) in [
        ("positionx", key.position[0]),
        ("positiony", key.position[1]),
        ("scalex", key.scale[0]),
        ("scaley", key.scale[1]),
        ("rotation", key.rotation_degrees),
        ("opacity", key.opacity),
    ] {
        if let Some(number) = field {
            value[name] = json!(number);
        }
    }
    if let Some(visible) = key.visible {
        value["visible"] = json!(visible);
    }
    value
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
    let document =
        ExportDocument::from_value(root.clone()).map_err(|_| "Invalid widget document")?;
    let model = document.widget_model().map_err(|error| match error {
        WidgetSourceError::Field("classname") => "Unsupported widget",
        WidgetSourceError::Field("design size") => "Invalid widget design size",
        WidgetSourceError::Field("bounds or opacity") => "Invalid widget bounds or opacity",
        WidgetSourceError::Field("visible") => "Invalid widget visibility",
        _ => "Invalid widget document",
    })?;
    let [width, height] = model.layout;
    // Shared bindings retain authored preorder even though child draw order
    // is sorted by Z. Keep the original options in the browser-facing model.
    let nodes: Vec<_> = authored_nodes(&root["widgetTree"])
        .into_iter()
        .zip(&model.nodes)
        .map(|((raw, parent), node)| {
            let options = raw.get("options").filter(|value| !value.is_null());
            let base = node.state;
            json!({
                "parent":parent, "options":options.cloned().unwrap_or_else(|| json!({})),
                "kind":raw["classname"], "children":node.children, "image":node.image,
                "label":node.label.as_ref().map(|label| json!({"text":label.text,"font_size":label.font_size,"color":label.color})),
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
        let tracks = action
            .track_indices()
            .iter()
            .map(|&node| {
                let frames = action
                    .track_frames(node)
                    .ok_or("Missing widget track")?
                    .map(|(key, tween)| frame_value(key, tween))
                    .collect::<Vec<_>>();
                Ok(json!([node, frames]))
            })
            .collect::<Result<Vec<_>, &'static str>>()?;
        actions.push(json!([name,{"duration":action.duration,"unit":action.unit,
            "loop":action.looping,"tracks":tracks}]));
    }
    Ok(json!({"tree":0,"nodes":nodes,"actions":actions,"width":width,"height":height}))
}
