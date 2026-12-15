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

pub fn source_plan(plist: &Value, source: &Value) -> Outcome {
    use crate::assets::image_source::{atlas_texture, external_texture};

    let definition = &plist["frames"];
    if definition.is_null()
        || definition == false
        || definition.as_f64() == Some(0.0)
        || definition.as_str() == Some("")
    {
        return Err("Plist is not a sprite atlas");
    }
    let frames = frames(definition)?;
    let selected = atlas_texture(plist, source)?;
    let texture = if selected.get("embedded").is_some() {
        selected
    } else {
        let names = selected["names"]
            .as_array()
            .ok_or("Invalid atlas candidates")?;
        let candidates: Vec<_> = names
            .iter()
            .map(|name| match external_texture(&source["plist"], name) {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(error) => json!({"ok":false,"error":error}),
            })
            .collect();
        json!({"candidates":candidates})
    };
    Ok(json!({"frames":frames,"texture":texture}))
}

fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid plist geometry")
}
#[cfg(target_arch = "wasm32")]
pub(crate) fn page_group_names(frames: &Value) -> impl Iterator<Item = &str> {
    frames
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, group)| {
            let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
            let has_rect = ["textureRect", "frame", "rect", "frameRect", "x"]
                .iter()
                .any(|key| group.get(key).is_some())
                || (!group["position"].is_null() && !group["size"].is_null());
            (["png", "webp", "jpg", "jpeg"].contains(&extension.as_str())
                && group.is_object()
                && !has_rect)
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
