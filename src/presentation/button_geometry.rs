use super::Outcome;
use crate::serialization::value::number;
use scene_logic::button::{ButtonGeometry, Edges, Part, TextureRole};
use scene_logic::uv::{TextureSize, UvRect};
use serde_json::{Value, json};

const INVALID: &str = "scene_definition_error: invalid repeat button dimensions";

fn read_part(part: &Value) -> Result<Part, &'static str> {
    let extent = |key| {
        number(&part[key])
            .filter(|value| (1.0..=f64::from(u32::MAX)).contains(value) && value.fract() == 0.0)
            .map(|value| value as u32)
            .ok_or(INVALID)
    };
    let texture = TextureSize::new(extent("width")?, extent("height")?).ok_or(INVALID)?;
    let uv = match part["uv"].as_object() {
        Some(uv) => {
            let edge = |key| uv.get(key).and_then(number).ok_or(INVALID);
            UvRect::new([edge("u0")?, edge("v0")?, edge("u1")?, edge("v1")?]).ok_or(INVALID)?
        }
        None => UvRect::FULL,
    };
    Ok(Part { texture, uv })
}

pub(super) fn compose(parts: &Value, width: &Value, layout: &Value) -> Outcome {
    let integer = |value: &Value| {
        value
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(INVALID)
    };
    let width = integer(width)?;
    let edge = read_part(&parts[0])?;
    let tile = read_part(&parts[1])?;
    let separate = layout["mode"] == "separate";
    let edges = match layout["mode"].as_str() {
        None | Some("left") => Edges::Left,
        Some("right") => Edges::Right,
        Some("both") => Edges::Both {
            left: integer(&layout["left"])?,
            right: integer(&layout["right"])?,
        },
        Some("separate") => Edges::Separate {
            right: read_part(&parts[2])?,
        },
        // The direct dispatch path historically left both caps unmirrored for unknown modes.
        Some(_) => Edges::Separate { right: edge },
    };
    let geometry = ButtonGeometry::compose(width, edge, tile, edges).map_err(|_| INVALID)?;
    let [width, height] = geometry.size;
    let layers = geometry.patches.map(|patch| {
        let texture = match patch.texture {
            TextureRole::Repeat => 1,
            TextureRole::Right if separate => 2,
            _ => 0,
        };
        let [mut u0, v0, mut u1, v1] = patch.uv.edges();
        if patch.flip_x {
            std::mem::swap(&mut u0, &mut u1);
        }
        json!([texture, {
            "x":patch.x,"y":0,"width":patch.width,"height":height,"u0":u0,"u1":u1,
            "v0":v0,"v1":v1,"repeatX":patch.repeat_x,"repeatY":1,"tiled":patch.repeat_x != 1.0
        }])
    });
    Ok(json!({"width":width,"height":height,"layers":layers}))
}
