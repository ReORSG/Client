use super::Outcome;
use crate::serialization::value::number;
use serde_json::{Value, json};

const SCENE_WIDTH: f64 = 1280.0;
const SCENE_HEIGHT: f64 = 720.0;

fn num(value: &Value) -> Result<f64, &'static str> {
    number(value).ok_or("scene_definition_error: invalid geometry")
}

pub fn dispatch(method: &str, args: &Value) -> Outcome {
    let a = &args[0];
    match method {
        "transform" => transform(a, false),
        "windowTransform" => transform(a, true),
        "point" | "inversePoint" => {
            let m: Vec<f64> = a
                .as_array()
                .filter(|a| a.len() == 6)
                .ok_or("invalid affine matrix")?
                .iter()
                .map(num)
                .collect::<Result<_, _>>()?;
            let mut x = num(&args[1])?;
            let mut y = num(&args[2])?;
            if method == "point" {
                // Affine projection: X = ax + cy + e; Y = bx + dy + f.
                Ok(json!({"x":m[0]*x+m[2]*y+m[4],"y":m[1]*x+m[3]*y+m[5]}))
            } else {
                let determinant = m[0] * m[3] - m[1] * m[2];
                if determinant == 0.0 {
                    return Ok(Value::Null);
                }
                x -= m[4];
                y -= m[5];
                // Inverse affine projection uses adjugate(M) / determinant(M).
                Ok(json!({"x":(m[3]*x-m[2]*y)/determinant,"y":(-m[1]*x+m[0]*y)/determinant}))
            }
        }
        "viewport" => viewport(num(a)?, num(&args[1])?, &args[2]),
        "contains" => {
            let x = num(&args[1])?;
            let y = num(&args[2])?;
            let left = num(&a["x"])?;
            let top = num(&a["y"])?;
            Ok(json!(
                x >= left
                    && x <= left + num(&a["width"])?
                    && y >= top
                    && y <= top + num(&a["height"])?
            ))
        }
        "imageGeometry" => image(a, &args[1]),
        "buttonGeometry" => super::button_geometry::compose(a, &args[1], &args[2]),
        "backgroundGeometry" => background(a),
        "windowGeometry" => window(a, &args[1]),
        "portraitRect" => super::geometry::portrait_rect(a, &args[1], &args[2]),
        _ => Err("unknown scene geometry operation"),
    }
}

fn transform(data: &Value, scale_in_geometry: bool) -> Outcome {
    let flip = |key: &str| match data.get(key) {
        None => Ok(1.0),
        Some(Value::Bool(v)) => Ok(if *v { -1.0 } else { 1.0 }),
        _ => Err("scene_definition_error: invalid transform"),
    };
    let scale = |key| {
        let value = num(&data[key])?;
        if scale_in_geometry && !(0.02..=32.0).contains(&value) {
            return Err("scene_definition_error: invalid scale");
        }
        Ok(if scale_in_geometry { 1.0 } else { value })
    };
    let x = scale("sx")? * flip("flip_x")?;
    let y = scale("sy")? * flip("flip_y")?;
    let angle = num(&data["rotate"])?;
    let (s, c) = angle.sin_cos();
    // M = translation * rotation * scale * reflection.
    Ok(json!([
        c * x,
        s * x,
        -s * y,
        c * y,
        num(&data["px"])?,
        num(&data["py"])?
    ]))
}

fn viewport(width: f64, height: f64, inset: &Value) -> Outcome {
    let edge = |name: &str| {
        if inset[name].is_null() {
            Ok(0.0)
        } else {
            num(&inset[name])
        }
    };
    let left = edge("left")?;
    let top = edge("top")?;
    let w = width - left - edge("right")?;
    let h = height - top - edge("bottom")?;
    if w <= 0.0 || h <= 0.0 {
        return Ok(Value::Null);
    }
    // SHOW_ALL: q = min(safe width / 1280, safe height / 720).
    let q = (w / SCENE_WIDTH).min(h / SCENE_HEIGHT);
    let game_width = SCENE_WIDTH * q;
    let game_height = SCENE_HEIGHT * q;
    // Each margin = (safe extent - scaled game extent) / 2.
    Ok(json!({"scale":q,"cx":left+w/2.0,"cy":top+h/2.0,
        "left":left+(w-game_width)/2.0,"top":top+(h-game_height)/2.0,
        "width":game_width,"height":game_height}))
}

fn image(image: &Value, data: &Value) -> Outcome {
    let default = json!({"u0":0.0,"v0":0.0,"u1":1.0,"v1":1.0});
    let uv = if data["uv"].is_null() {
        &default
    } else {
        &data["uv"]
    };
    let u0 = num(&uv["u0"])?;
    let u1 = num(&uv["u1"])?;
    let v0 = num(&uv["v0"])?;
    let v1 = num(&uv["v1"])?;
    if u0 < 0.0 || v0 < 0.0 || u1 > 1.0 || v1 > 1.0 || u1 <= u0 || v1 <= v0 {
        return Err("scene_definition_error: invalid UV");
    }
    // Selected image extent = texture dimensions * normalized UV span.
    let width = num(&image["width"])? * (u1 - u0);
    let height = num(&image["height"])? * (v1 - v0);
    Ok(
        json!({"width":width,"height":height,"patches":[{"x":0,"y":0,"width":width,"height":height,"u0":u0,"v0":v0,"u1":u1,"v1":v1}]}),
    )
}

fn background(image: &Value) -> Outcome {
    let width = num(&image["width"])?;
    let height = num(&image["height"])?;
    if width <= 0.0 || height <= 0.0 {
        return Err("scene_definition_error: invalid background size");
    }
    // Cover scale = max(scene width / image width, scene height / image height).
    // The centered UV span is the scene extent divided by the scaled image extent.
    let scale = (SCENE_WIDTH / width).max(SCENE_HEIGHT / height);
    let u0 = (1.0 - (SCENE_WIDTH / (width * scale)).min(1.0)) / 2.0;
    let v0 = (1.0 - (SCENE_HEIGHT / (height * scale)).min(1.0)) / 2.0;
    Ok(json!({"width":SCENE_WIDTH,"height":SCENE_HEIGHT,"patches":[
        {"x":0,"y":0,"width":SCENE_WIDTH,"height":SCENE_HEIGHT,"u0":u0,"v0":v0,"u1":1.0-u0,"v1":1.0-v0}
    ]}))
}

fn window(image: &Value, data: &Value) -> Outcome {
    let authored_width = num(&data["size"]["width"])?;
    let authored_height = num(&data["size"]["height"])?;
    let scale = |key| data.get(key).map_or(Ok(1.0), num);
    // Destination extent = round_ties_even(authored extent * axis scale).
    let width = (authored_width * scale("sx")?).round_ties_even();
    let height = (authored_height * scale("sy")?).round_ties_even();
    let left = num(&data["slice"]["left"])?;
    let right = num(&data["slice"]["right"])?;
    let top = num(&data["slice"]["top"])?;
    let bottom = num(&data["slice"]["bottom"])?;
    let iw = num(&image["width"])?;
    let ih = num(&image["height"])?;
    if [authored_width, authored_height, left, right, top, bottom]
        .iter()
        .any(|v| *v <= 0.0 || v.fract() != 0.0)
        || authored_width > 8192.0
        || authored_height > 8192.0
        || left + right >= iw
        || top + bottom >= ih
        || authored_width < left + right + 1.0
        || authored_height < top + bottom + 1.0
        || !width.is_finite()
        || !height.is_finite()
        || width < left + right + 1.0
        || height < top + bottom + 1.0
        || !matches!(data["fill"].as_str(), Some("repeat" | "stretch"))
        || data["alpha"] != "source"
        || !data["source"].is_null()
        || !data["uv"].is_null()
    {
        return Err("scene_definition_error: invalid nine-slice");
    }
    let xs = [0.0, left, iw - right, iw];
    let ys = [0.0, top, ih - bottom, ih];
    let dx = [0.0, left, width - right, width];
    let dy = [0.0, top, height - bottom, height];
    let repeat = data["fill"] == "repeat";
    let mut patches = Vec::with_capacity(9);
    for row in 0..3 {
        for col in 0..3 {
            // Patch extent is the difference of adjacent edges; UV = source edge / texture extent.
            let sw = xs[col + 1] - xs[col];
            let sh = ys[row + 1] - ys[row];
            let dw = dx[col + 1] - dx[col];
            let dh = dy[row + 1] - dy[row];
            // Repetition count = destination extent / source tile extent; one quad per patch.
            patches.push(json!({"x":dx[col],"y":dy[row],"width":dw,"height":dh,
            "u0":xs[col]/iw,"v0":ys[row]/ih,"u1":xs[col+1]/iw,"v1":ys[row+1]/ih,
            "repeatX":if repeat && col==1 {dw/sw} else {1.0},
            "repeatY":if repeat && row==1 {dh/sh} else {1.0},"tiled":repeat}));
        }
    }
    Ok(json!({"width":width,"height":height,"patches":patches}))
}
