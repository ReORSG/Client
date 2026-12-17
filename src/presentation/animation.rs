use super::Outcome;
use crate::serialization::value::number;
use scene_logic::{
    animation::{DrawProperties, Keyframe, Timeline, Transform},
    geometry::Affine,
};
use serde_json::{Value, json};

mod pose;
pub(crate) use pose::pose;

pub type Matrix = [f64; 6];
fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid animation number")
}
pub fn multiply(p: Matrix, m: Matrix) -> Matrix {
    Affine(p).compose(Affine(m)).0
}
fn transform(v: &Value) -> Result<Transform, &'static str> {
    Ok(Transform {
        scale: [n(&v["cX"])?, n(&v["cY"])?],
        skew: [n(&v["kX"])?, n(&v["kY"])?],
        position: [n(&v["x"])?, n(&v["y"])?],
    })
}

fn matrix(v: &Value) -> Result<Matrix, &'static str> {
    Ok(transform(v)?.matrix().0)
}
pub use scene_logic::animation::easing;
fn active_key(frames: &[Value], at: f64) -> Result<usize, &'static str> {
    // Parsed Armature timelines are sorted by frame. Find the upper bound so
    // sampling still selects the last matching key and holds the first in pre-roll.
    let (mut start, mut end) = (0, frames.len());
    while start < end {
        let middle = start + (end - start) / 2;
        if n(&frames[middle]["fi"])? <= at {
            start = middle + 1;
        } else {
            end = middle;
        }
    }
    Ok(start.saturating_sub(1))
}

pub fn sample(frames: &Value, at: f64) -> Outcome {
    let Some(frames) = frames.as_array().filter(|f| !f.is_empty()) else {
        return Ok(Value::Null);
    };
    let index = active_key(frames, at)?;
    let a = &frames[index];
    let mut value = a.clone();
    let Some(b) = frames.get(index + 1).filter(|_| a["tweenFrame"] == true) else {
        return Ok(value);
    };
    let key = |value: &Value, tween| {
        let mut color = [0.0; 4];
        for (index, component) in color.iter_mut().enumerate() {
            *component = n(&value["color"][index])?;
        }
        Ok(Keyframe {
            frame: n(&value["fi"])?,
            transform: transform(value)?,
            tween,
            color,
            display: None,
            draw: DrawProperties::default(),
        })
    };
    let keys = [key(a, Some(n(&a["twE"])?))?, key(b, None)?];
    let interpolated = Timeline::new(&keys)
        .map_err(|_| "Invalid animation timeline")?
        .sample_at(at)
        .ok_or("Missing animation sample")?;
    let Transform {
        position: [x, y],
        scale: [sx, sy],
        skew: [kx, ky],
    } = interpolated.transform;
    for (name, channel) in [
        ("x", x),
        ("y", y),
        ("cX", sx),
        ("cY", sy),
        ("kX", kx),
        ("kY", ky),
    ] {
        value[name] = json!(channel);
    }
    value["color"] = json!(interpolated.color);
    Ok(value)
}

pub(crate) fn read_matrix(v: &Value) -> Result<Matrix, &'static str> {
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
