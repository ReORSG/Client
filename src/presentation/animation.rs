use super::{Outcome, lerp};
use crate::serialization::value::number;
use scene_logic::{animation::Transform, geometry::Affine};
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
    let mut index = 0;
    while index + 1 < frames.len() && n(&frames[index + 1]["fi"])? <= at {
        index += 1;
    }
    Ok(index)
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

pub(super) fn read_matrix(v: &Value) -> Result<Matrix, &'static str> {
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
