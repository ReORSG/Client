use super::Outcome;
use crate::serialization::value::number;
use scene_logic::atlas::{Frame, Rotation, Trim};
use scene_logic::uv::{PixelRect, TextureSize, UvRect};
use serde_json::{Value, json};
use std::collections::BTreeMap;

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
fn first<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| v.get(k).filter(|v| !v.is_null()))
}
fn numbers(v: &Value, count: usize) -> Result<Vec<f64>, &'static str> {
    fn flatten(v: &Value, values: &mut Vec<f64>) -> Result<(), &'static str> {
        if let Some(array) = v.as_array() {
            for item in array {
                flatten(item, values)?;
            }
        } else {
            values.push(n(v)?);
        }
        Ok(())
    }
    let mut result = Vec::new();
    if let Some(text) = v.as_str() {
        let stripped: String = text
            .chars()
            .filter(|c| !c.is_whitespace() && !['{', '}', '\u{feff}'].contains(c))
            .collect();
        for part in stripped.split(',') {
            result.push(crate::assets::plist::decimal(part)?);
        }
    } else if v.is_array() {
        flatten(v, &mut result)?;
    } else if v.is_object() {
        if count == 4 && !v["origin"].is_null() && !v["size"].is_null() {
            result = numbers(&v["origin"], 2)?;
            result.extend(numbers(&v["size"], 2)?);
        } else {
            let keys: &[&[&str]] = if count == 4 {
                &[&["x"], &["y"], &["w", "width"], &["h", "height"]]
            } else {
                &[&["x", "w", "width"], &["y", "h", "height"]]
            };
            for names in keys {
                result.push(n(first(v, names).ok_or("Invalid plist geometry")?)?);
            }
        }
    }
    if result.len() != count {
        return Err("Invalid plist geometry");
    }
    Ok(result)
}
fn rect(frame: &Value) -> Result<Option<(Vec<f64>, &'static str)>, &'static str> {
    for key in ["textureRect", "frame", "rect", "frameRect"] {
        if let Some(v) = frame.get(key) {
            return Ok(Some((numbers(v, 4)?, key)));
        }
    }
    if frame.get("x").is_some() {
        return Ok(Some((numbers(frame, 4)?, "direct")));
    }
    if !frame["position"].is_null() && !frame["size"].is_null() {
        let mut v = numbers(&frame["position"], 2)?;
        v.extend(numbers(&frame["size"], 2)?);
        return Ok(Some((v, "position")));
    }
    Ok(None)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn page_group_names(frames: &Value) -> impl Iterator<Item = &str> {
    frames
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, group)| {
            let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
            (["png", "webp", "jpg", "jpeg"].contains(&extension.as_str())
                && group.is_object()
                && matches!(rect(group), Ok(None)))
            .then_some(name.as_str())
        })
}
fn geometry(frame: &Value, rect: Vec<f64>, key: &str) -> Outcome {
    let rotated = first(frame, &["textureRotated", "rotated"])
        .map(|v| v.as_bool().ok_or("Invalid atlas rotation"))
        .transpose()?
        .unwrap_or(false);
    let (x, y, rw, rh) = (rect[0], rect[1], rect[2], rect[3]);
    let trim = if let Some(v) = frame.get("spriteSize") {
        numbers(v, 2)?
    } else if rotated && key == "frameRect" {
        vec![rh, rw]
    } else {
        vec![rw, rh]
    };
    let (tw, th) = (trim[0], trim[1]);
    let (sw, sh) = if rotated { (th, tw) } else { (tw, th) };
    let original = if let Some(v) = first(frame, &["spriteSourceSize", "sourceSize"]) {
        numbers(v, 2)?
    } else if frame.get("originalWidth").is_some() {
        vec![
            n(&frame["originalWidth"])?.abs(),
            n(&frame["originalHeight"])?.abs(),
        ]
    } else {
        vec![tw, th]
    };
    let (width, height) = (original[0], original[1]);
    let (ox, oy) =
        if let Some(v) = first(frame, &["spriteColorRect", "sourceColorRect", "sourceRect"]) {
            let b = numbers(v, 4)?;
            if b[2] != tw || b[3] != th {
                return Err("Inconsistent atlas trim rectangle");
            }
            (b[0], b[1])
        } else if let Some(v) = frame.get("cornerOffset") {
            let b = numbers(v, 2)?;
            (b[0], b[1])
        } else {
            let offset = if let Some(v) = first(frame, &["spriteOffset", "offset"]) {
                numbers(v, 2)?
            } else {
                vec![
                    first(frame, &["offsetX"])
                        .map(n)
                        .transpose()?
                        .unwrap_or(0.0),
                    first(frame, &["offsetY"])
                        .map(n)
                        .transpose()?
                        .unwrap_or(0.0),
                ]
            };
            // Trim is centered in the original image; positive scene Y subtracts from image Y.
            (
                (width - tw) / 2.0 + offset[0],
                (height - th) / 2.0 - offset[1],
            )
        };
    if [x, y, rw, rh, tw, th, width, height, ox, oy]
        .iter()
        .any(|v| v.fract() != 0.0)
        || [rw, rh, tw, th, width, height].iter().any(|v| *v <= 0.0)
        || x < 0.0
        || y < 0.0
        || ox < 0.0
        || oy < 0.0
        || ox + tw > width
        || oy + th > height
    {
        return Err("Invalid atlas frame bounds");
    }
    Ok(
        json!({"x":x,"y":y,"sw":sw,"sh":sh,"tw":tw,"th":th,"width":width,"height":height,"ox":ox,"oy":oy,"rotated":rotated}),
    )
}
fn visit(
    value: &Value,
    path: &str,
    found: &mut BTreeMap<String, Value>,
) -> Result<(), &'static str> {
    if !value.is_object() && !value.is_array() {
        return Err("Invalid atlas frame entry");
    }
    if let Some((rect, key)) = rect(value)? {
        let name = first(value, &["name"])
            .map(|v| v.as_str().ok_or("Duplicate or unnamed atlas frame"))
            .transpose()?
            .unwrap_or(path);
        if name.is_empty() || found.contains_key(name) {
            return Err("Duplicate or unnamed atlas frame");
        }
        found.insert(name.to_owned(), geometry(value, rect, key)?);
        return Ok(());
    }
    let entries: Vec<(String, &Value)> = if let Some(map) = value.as_object() {
        map.iter().map(|(k, v)| (k.clone(), v)).collect()
    } else {
        value
            .as_array()
            .ok_or("Invalid atlas frame entry")?
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect()
    };
    for (key, child) in entries {
        let next = if ["frames", "sprites"].contains(&key.as_str()) {
            path.to_owned()
        } else if path.is_empty() {
            key
        } else {
            format!("{path}/{key}")
        };
        visit(child, &next, found)?;
    }
    Ok(())
}
pub fn frames(value: &Value) -> Outcome {
    let mut found = BTreeMap::new();
    visit(value, "", &mut found)?;
    if found.is_empty() {
        return Err("Empty atlas");
    }
    Ok(json!(found.into_iter().collect::<Vec<_>>()))
}
