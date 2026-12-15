use super::Outcome;
use crate::serialization::value::number;
use scene_logic::atlas::{Frame, FrameError, Rotation, Trim, frame_geometry};
use scene_logic::plist::Value as Plist;
use scene_logic::uv::{PixelRect, TextureSize, UvRect};
use serde_json::{Value, json};
use std::rc::Rc;

pub fn restore(frame: &Value, width: &Value, height: &Value) -> Outcome {
    let integer = |value: &Value| {
        let value = n(value)?;
        if (0.0..=f64::from(u32::MAX)).contains(&value) && value.fract() == 0.0 {
            Ok(value as u32)
        } else {
            Err("Invalid atlas frame bounds")
        }
    };
    let atlas =
        TextureSize::new(integer(width)?, integer(height)?).ok_or("Invalid atlas texture size")?;
    let packed = PixelRect::new(
        [integer(&frame["x"])?, integer(&frame["y"])?],
        [integer(&frame["sw"])?, integer(&frame["sh"])?],
        atlas,
    )
    .ok_or("Invalid packed atlas frame bounds")?;
    let original = TextureSize::new(integer(&frame["width"])?, integer(&frame["height"])?)
        .ok_or("Invalid atlas frame bounds")?;
    let rotation = match frame["rotated"].as_bool() {
        Some(true) => Rotation::Clockwise,
        Some(false) => Rotation::None,
        None => return Err("Invalid atlas rotation"),
    };
    let trim = Trim::TopLeft([integer(&frame["ox"])?, integer(&frame["oy"])?]);
    let plan = Frame {
        packed,
        rotation,
        original,
        trim,
    }
    .restore(atlas, UvRect::FULL)
    .map_err(|_| "Invalid atlas frame bounds")?;
    let copy = plan.copy.ok_or("Empty atlas frame")?;
    let [x, y] = copy.packed.origin();
    let [width, height] = copy.packed.size();
    Ok(
        json!({"size":plan.output,"source":[x,y,width,height],"origin":copy.origin,
        "rotated":copy.rotation == Rotation::Clockwise}),
    )
}

fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid plist geometry")
}
#[cfg(target_arch = "wasm32")]
pub(crate) fn page_group_names(frames: &Plist) -> impl Iterator<Item = &str> {
    let groups = match frames {
        Plist::Object(groups) => Some(groups),
        _ => None,
    };
    groups.into_iter().flatten().filter_map(|(name, group)| {
        let Plist::Object(fields) = group.as_ref() else {
            return None;
        };
        let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
        let has = |key: &str| {
            fields
                .get(key)
                .is_some_and(|value| !matches!(value.as_ref(), Plist::Null))
        };
        let has_rect = ["textureRect", "frame", "rect", "frameRect"]
            .into_iter()
            .any(has)
            || (has("x") && has("y") && (has("w") || has("width")) && (has("h") || has("height")))
            || (has("position") && has("size"));
        (["png", "webp", "jpg", "jpeg"].contains(&extension.as_str()) && !has_rect)
            .then_some(name.as_str())
    })
}

fn plist_value(value: &Value) -> Plist {
    match value {
        Value::Null => Plist::Null,
        Value::Bool(value) => Plist::Boolean(*value),
        Value::Number(value) => Plist::Real(value.as_f64().unwrap_or(f64::NAN)),
        Value::String(value) => Plist::String(value.clone()),
        Value::Array(values) => Plist::Array(
            values
                .iter()
                .map(|value| Rc::new(plist_value(value)))
                .collect(),
        ),
        Value::Object(values) => Plist::Object(
            values
                .iter()
                .map(|(key, value)| (key.clone(), Rc::new(plist_value(value))))
                .collect(),
        ),
    }
}

pub fn frames(value: &Value) -> Outcome {
    let (_, frames) = frame_plan(&plist_value(value))?;
    Ok(json!(frames))
}

type FramePlan = ([u32; 2], Vec<(String, Value)>);

pub(crate) fn frame_plan(frames: &Plist) -> Result<FramePlan, &'static str> {
    let geometry = frame_geometry(frames).map_err(|error| match error {
        FrameError::MissingFrames => "Empty atlas",
        FrameError::DuplicateFrame(_) => "Duplicate or unnamed atlas frame",
        FrameError::InvalidFrame(_) => "Invalid atlas frame bounds",
        FrameError::Limit => "Atlas frame limit exceeded",
    })?;
    let mut extent = [0; 2];
    let entries = geometry
        .into_iter()
        .map(|(name, frame)| {
            let [x, y] = frame.packed_origin();
            let [sw, sh] = frame.packed_size();
            let [width, height] = frame.original().extent();
            let [ox, oy] = frame.trim_origin();
            let rotated = frame.rotation() == Rotation::Clockwise;
            let [tw, th] = if rotated { [sh, sw] } else { [sw, sh] };
            let [right, bottom] = frame.packed_extent();
            extent[0] = extent[0].max(right);
            extent[1] = extent[1].max(bottom);
            (
                name,
                json!({"x":f64::from(x),"y":f64::from(y),
                    "sw":f64::from(sw),"sh":f64::from(sh),"tw":f64::from(tw),"th":f64::from(th),
                    "width":width,"height":height,"ox":f64::from(ox),"oy":f64::from(oy),
                    "rotated":rotated}),
            )
        })
        .collect();
    Ok((extent, entries))
}
