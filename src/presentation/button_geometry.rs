use super::Outcome;
use crate::serialization::value::number;
use serde_json::{Value, json};

const INVALID: &str = "scene_definition_error: invalid repeat button dimensions";
const MAX_EXTENT: u64 = 8192;
const MAX_PIXELS: u64 = 16_777_216;

struct Crop {
    x0: f64,
    x1: f64,
    y0: f64,
    y1: f64,
    texture_width: f64,
    height: u64,
}

impl Crop {
    fn read(part: &Value) -> Result<Self, &'static str> {
        let extent = |key| {
            number(&part[key])
                .filter(|value| *value >= 1.0 && value.fract() == 0.0)
                .ok_or(INVALID)
        };
        let w = extent("width")?;
        let h = extent("height")?;
        let uv = part["uv"].as_object();
        let edge = |key, fallback| match uv {
            Some(uv) => uv
                .get(key)
                .and_then(number)
                .filter(|v| (0.0..=1.0).contains(v))
                .ok_or(INVALID),
            None => Ok(fallback),
        };
        // Restore each source edge to its nearest integer pixel, with ties to even.
        let x0 = (edge("u0", 0.0)? * w).round_ties_even();
        let x1 = (edge("u1", 1.0)? * w).round_ties_even();
        let y0 = (edge("v0", 0.0)? * h).round_ties_even();
        let y1 = (edge("v1", 1.0)? * h).round_ties_even();
        if x0 >= x1 || y0 >= y1 {
            return Err(INVALID);
        }
        Ok(Self {
            x0,
            x1,
            y0: y0 / h,
            y1: y1 / h,
            texture_width: w,
            height: (y1 - y0) as u64,
        })
    }
}

pub(super) fn compose(parts: &Value, width: &Value, layout: &Value) -> Outcome {
    let width = width
        .as_u64()
        .filter(|width| (1..=MAX_EXTENT).contains(width))
        .ok_or(INVALID)?;
    let edge = Crop::read(&parts[0])?;
    let tile = Crop::read(&parts[1])?;
    let h = edge.height;
    if !(1..=MAX_EXTENT).contains(&h)
        || width
            .checked_mul(h)
            .is_none_or(|pixels| pixels > MAX_PIXELS)
        || tile.height != h
    {
        return Err(INVALID);
    }
    let separate = layout["mode"] == "separate";
    let right_crop = if separate {
        Some(Crop::read(&parts[2])?)
    } else {
        None
    };
    let right = right_crop.as_ref().unwrap_or(&edge);
    if right.height != h {
        return Err(INVALID);
    }
    let edge_width = (edge.x1 - edge.x0) as u64;
    let (l, r) = if layout["mode"] == "both" {
        let l = layout["left"].as_u64().ok_or(INVALID)?;
        let r = layout["right"].as_u64().ok_or(INVALID)?;
        if l == 0 || r == 0 || l.checked_add(r).is_none_or(|sum| sum > edge_width) {
            return Err(INVALID);
        }
        (l, r)
    } else {
        (edge_width, (right.x1 - right.x0) as u64)
    };
    let middle = width
        .checked_sub(l)
        .and_then(|room| room.checked_sub(r))
        .filter(|room| *room > 0)
        .ok_or(INVALID)?;
    let patch = |x, span, crop: &Crop, from, to, repeat: f64| {
        json!({
            "x":x,"y":0,"width":span,"height":h,"u0":from/crop.texture_width,"u1":to/crop.texture_width,
            "v0":crop.y0,"v1":crop.y1,"repeatX":repeat,"repeatY":1,"tiled":repeat != 1.0
        })
    };
    // Repeat count = available middle width / original tile width.
    let tile_repeat = middle as f64 / (tile.x1 - tile.x0);
    let (left_from, left_to) = if layout["mode"] == "right" {
        (edge.x1, edge.x0)
    } else {
        (edge.x0, edge.x0 + l as f64)
    };
    let (right_from, right_to) = match layout["mode"].as_str() {
        None | Some("left") => (edge.x1, edge.x0),
        _ => (right.x1 - r as f64, right.x1),
    };
    Ok(json!({"width":width,"height":h,"layers":[
        [0,patch(0,l,&edge,left_from,left_to,1.0)],
        [1,patch(l,middle,&tile,tile.x0,tile.x1,tile_repeat)],
        [if separate {2} else {0},patch(l+middle,r,right,right_from,right_to,1.0)]
    ]}))
}
