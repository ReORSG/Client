use super::{Outcome, lerp};
use crate::serialization::value::number;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub type Matrix = [f64; 6];
fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid animation number")
}
pub fn multiply(p: Matrix, m: Matrix) -> Matrix {
    // Affine composition P*M with [a,b,c,d,tx,ty] column vectors.
    [
        p[0] * m[0] + p[2] * m[1],
        p[1] * m[0] + p[3] * m[1],
        p[0] * m[2] + p[2] * m[3],
        p[1] * m[2] + p[3] * m[3],
        p[0] * m[4] + p[2] * m[5] + p[4],
        p[1] * m[4] + p[3] * m[5] + p[5],
    ]
}
fn matrix(v: &Value) -> Result<Matrix, &'static str> {
    let cx = n(&v["cX"])?;
    let cy = n(&v["cY"])?;
    let kx = n(&v["kX"])?;
    let ky = n(&v["kY"])?;
    // Cocos bone axes use kY for the first column and kX for the second.
    Ok([
        cx * ky.cos(),
        cx * ky.sin(),
        cy * kx.sin(),
        cy * kx.cos(),
        n(&v["x"])?,
        n(&v["y"])?,
    ])
}
pub fn easing(code: f64, r: f64) -> f64 {
    use std::f64::consts::PI;
    // Sine EaseIn/Out/InOut; quadratic through quartic polynomial modes follow in groups of three.
    if code == 1.0 {
        return 1.0 - (r * PI / 2.0).cos();
    }
    if code == 2.0 {
        return (r * PI / 2.0).sin();
    }
    if code == 3.0 {
        return (1.0 - (PI * r).cos()) / 2.0;
    }
    if code.fract() != 0.0 || !(4.0..=12.0).contains(&code) {
        return r;
    }
    let code = code as i32;
    let power = 2 + (code - 4) / 3;
    match (code - 4) % 3 {
        0 => r.powi(power),
        1 => 1.0 - (1.0 - r).powi(power),
        _ if r < 0.5 => (2.0 * r).powi(power) / 2.0,
        _ => 1.0 - (2.0 * (1.0 - r)).powi(power) / 2.0,
    }
}
pub fn sample(frames: &Value, at: f64) -> Outcome {
    let Some(frames) = frames.as_array().filter(|f| !f.is_empty()) else {
        return Ok(Value::Null);
    };
    let mut index = 0;
    while index + 1 < frames.len() && n(&frames[index + 1]["fi"])? <= at {
        index += 1;
    }
    let a = &frames[index];
    let mut value = a.clone();
    let Some(b) = frames.get(index + 1).filter(|_| a["tweenFrame"] == true) else {
        return Ok(value);
    };
    // Interpolation uses direct skew differences, without shortest-angle wrapping.
    let r = easing(
        n(&a["twE"])?,
        ((at - n(&a["fi"])?) / (n(&b["fi"])? - n(&a["fi"])?)).clamp(0.0, 1.0),
    );
    for key in ["x", "y", "cX", "cY", "kX", "kY"] {
        value[key] = json!(lerp(n(&a[key])?, n(&b[key])?, r));
    }
    let mut color = Vec::new();
    for i in 0..4 {
        color.push(lerp(n(&a["color"][i])?, n(&b["color"][i])?, r));
    }
    value["color"] = json!(color);
    Ok(value)
}

pub(crate) fn pose(armature: &Value, movement: &Value, elapsed: f64) -> Outcome {
    let duration = n(&movement["duration"])?;
    if duration < 1.0 {
        return Err("Invalid movement duration");
    }
    // Logical 60 fps is independent of rendering cadence; non-looping clips hold duration - 1.
    let logical = (elapsed * 60.0).floor().max(0.0);
    let looping = movement["loop"] == true;
    let at = if looping {
        logical % duration
    } else {
        logical.min(duration - 1.0)
    };
    let bones = armature["ordered"]
        .as_array()
        .ok_or("Invalid armature bones")?;
    let mut world = BTreeMap::<String, Value>::new();
    let mut draw = Vec::new();
    for (index, b) in bones.iter().enumerate() {
        let name = b["name"].as_str().ok_or("Missing bone name")?;
        let f = sample(&movement["timelines"][name]["frames"], at)?;
        let mut v = b.clone();
        if !f.is_null() {
            for key in ["x", "y", "kX", "kY"] {
                v[key] = json!(n(&v[key])? + n(&f[key])?);
            }
            for key in ["cX", "cY"] {
                v[key] = json!(n(&v[key])? + n(&f[key])? - 1.0);
            }
        }
        if let Some(parent) = b["parent"].as_str().filter(|s| !s.is_empty()) {
            let p = world.get(parent).ok_or("Unknown bone parent")?;
            let m = read_matrix(&p["matrix"])?;
            let x = n(&v["x"])?;
            let y = n(&v["y"])?;
            // Parent matrix transforms position; scale multiplies and skew adds before reconstruction.
            v["x"] = json!(m[0] * x + m[2] * y + m[4]);
            v["y"] = json!(m[1] * x + m[3] * y + m[5]);
            for key in ["cX", "cY"] {
                v[key] = json!(n(&v[key])? * n(&p[key])?);
            }
            for key in ["kX", "kY"] {
                v[key] = json!(n(&v[key])? + n(&p[key])?);
            }
        }
        let m = matrix(&v)?;
        v["matrix"] = json!(m);
        world.insert(name.to_owned(), v);
        let display_index = f
            .get("dI")
            .filter(|v| !v.is_null())
            .unwrap_or(&b["dI"])
            .as_f64()
            .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v < usize::MAX as f64)
            .map(|v| v as i64)
            .unwrap_or(-1);
        if let Some(display) = usize::try_from(display_index)
            .ok()
            .and_then(|i| b["displays"].get(i))
        {
            let color = f
                .get("color")
                .cloned()
                .unwrap_or(json!([255, 255, 255, 255]));
            // Normalize 8-bit authored tint to the renderer's unit interval.
            let tint = (0..4)
                .map(|i| n(&color[i]).map(|v| v / 255.0))
                .collect::<Result<Vec<_>, _>>()?;
            draw.push(json!({"boneIndex":index,"displayIndex":display_index,"matrix":multiply(m,matrix(&display["skin"])?),"z":n(&b["z"])?+f.get("z").map(n).transpose()?.unwrap_or(0.0),"tint":tint,"blend":[f.get("bd_src").cloned().unwrap_or(json!(770)),f.get("bd_dst").cloned().unwrap_or(json!(771))]}));
        }
    }
    let order = armature["order"].as_array().ok_or("Invalid bone order")?;
    draw.sort_by(|a, b| {
        a["z"]
            .as_f64()
            .unwrap_or_default()
            .total_cmp(&b["z"].as_f64().unwrap_or_default())
            .then_with(|| {
                let rank = |d: &Value| {
                    order.iter().position(|name| {
                        *name == bones[d["boneIndex"].as_u64().unwrap_or_default() as usize]["name"]
                    })
                };
                rank(a).cmp(&rank(b))
            })
    });
    Ok(json!({"draw":draw,"finished":!looping && logical>=duration,
        "loopCompleted":looping && logical>=duration}))
}

fn read_matrix(v: &Value) -> Result<Matrix, &'static str> {
    let values = v
        .as_array()
        .filter(|a| a.len() == 6)
        .ok_or("Invalid affine matrix")?;
    let mut matrix = [0.0; 6];
    for (target, source) in matrix.iter_mut().zip(values) {
        *target = n(source)?;
    }
    Ok(matrix)
}
pub fn dispatch(method: &str, a: &Value) -> Outcome {
    match method {
        "multiply" => Ok(json!(multiply(read_matrix(&a[0])?, read_matrix(&a[1])?))),
        "multiplyBatch" => {
            let pairs = a[0].as_array().ok_or("Invalid affine matrix batch")?;
            let matrices = pairs
                .iter()
                .map(|pair| Ok(multiply(read_matrix(&pair[0])?, read_matrix(&pair[1])?)))
                .collect::<Result<Vec<_>, &'static str>>()?;
            Ok(json!(matrices))
        }
        "matrix" => Ok(json!(matrix(&a[0])?)),
        "easing" => Ok(json!(easing(n(&a[0])?, n(&a[1])?))),
        "sample" => sample(&a[0], n(&a[1])?),
        "pose" => pose(&a[0], &a[1], n(&a[2])?),
        "parseWidgets" => super::widget_source::parse(&a[0]),
        "atlasFrames" => super::atlas::frames(&a[0]),
        "restoreAtlasFrame" => super::atlas::restore(&a[0], &a[1], &a[2]),
        "widgetPose" => super::widget::pose(&a[0], &a[1], n(&a[2])?),
        _ => Err("Unknown animation operation"),
    }
}
