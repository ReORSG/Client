use super::Outcome;
use crate::serialization::value::number;
use scene_logic::geometry::{Affine, SCENE_HEIGHT, SCENE_WIDTH, Viewport};
use scene_logic::uv::{TextureSize, UvRect};
use scene_logic::window::{Fill, OutputLimits, SliceMode, Window};
use serde_json::{Value, json};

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
            let matrix = Affine(m.try_into().map_err(|_| "invalid affine matrix")?);
            let point = [num(&args[1])?, num(&args[2])?];
            let projected = if method == "point" {
                Some(matrix.project(point))
            } else {
                matrix.unproject(point)
            };
            Ok(projected.map_or(Value::Null, |[x, y]| json!({"x":x,"y":y})))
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
        None => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        _ => Err("scene_definition_error: invalid transform"),
    };
    let scale = |key| {
        let value = num(&data[key])?;
        if scale_in_geometry && !(0.02..=32.0).contains(&value) {
            return Err("scene_definition_error: invalid scale");
        }
        Ok(if scale_in_geometry { 1.0 } else { value })
    };
    let x = scale("sx")?;
    let flip_x = flip("flip_x")?;
    let y = scale("sy")?;
    let flip_y = flip("flip_y")?;
    let angle = num(&data["rotate"])?;
    let origin = [num(&data["px"])?, num(&data["py"])?];
    Ok(json!(
        Affine::placement(origin, [x, y], angle, [flip_x, flip_y]).0
    ))
}

fn viewport(width: f64, height: f64, inset: &Value) -> Outcome {
    let edge = |name: &str| {
        if inset[name].is_null() {
            Ok(0.0)
        } else {
            num(&inset[name])
        }
    };
    let insets = [edge("left")?, edge("top")?, edge("right")?, edge("bottom")?];
    let Some(viewport) = Viewport::show_all([width, height], insets) else {
        return Ok(Value::Null);
    };
    let [cx, cy] = viewport.center;
    let [left, top] = viewport.origin;
    let [width, height] = viewport.size;
    Ok(json!({"scale":viewport.scale,"cx":cx,"cy":cy,
        "left":left,"top":top,"width":width,"height":height}))
}

fn uv_rect(uv: Option<&Value>) -> Result<UvRect, &'static str> {
    let Some(uv) = uv else {
        return Ok(UvRect::FULL);
    };
    let u0 = num(&uv["u0"])?;
    let u1 = num(&uv["u1"])?;
    let v0 = num(&uv["v0"])?;
    let v1 = num(&uv["v1"])?;
    UvRect::new([u0, v0, u1, v1]).ok_or("scene_definition_error: invalid UV")
}

fn image(image: &Value, data: &Value) -> Outcome {
    let [u0, v0, u1, v1] = uv_rect(data.get("uv").filter(|uv| !uv.is_null()))?.edges();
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

const INVALID_SLICE: &str = "scene_definition_error: invalid slice";

// Client renders slice patches directly and does not allocate a raster of the output size.
const WINDOW_LIMITS: OutputLimits = OutputLimits {
    max_side: u32::MAX,
    max_pixels: u64::MAX,
};

pub(crate) fn validate_window(data: &Value) -> Result<(), &'static str> {
    read_window(data)?
        .0
        .output_size(WINDOW_LIMITS)
        .map(|_| ())
        .map_err(|_| INVALID_SLICE)
}

fn pixel_dimension(value: &Value) -> Result<u32, &'static str> {
    let value = num(value)?;
    if !(0.0..=f64::from(u32::MAX)).contains(&value) || value.fract() != 0.0 {
        return Err(INVALID_SLICE);
    }
    Ok(value as u32)
}

fn read_window(data: &Value) -> Result<(Window, UvRect), &'static str> {
    let uv = uv_rect(data.get("uv"))?;
    let size = [
        pixel_dimension(&data["size"]["width"])?,
        pixel_dimension(&data["size"]["height"])?,
    ];
    let edges = [
        [
            pixel_dimension(&data["slice"]["left"])?,
            pixel_dimension(&data["slice"]["right"])?,
        ],
        [
            pixel_dimension(&data["slice"]["top"])?,
            pixel_dimension(&data["slice"]["bottom"])?,
        ],
    ];
    let mode = match data.get("slice_mode").map(Value::as_str) {
        None | Some(Some("nine")) => SliceMode::Nine,
        Some(Some("horizontal")) => SliceMode::Horizontal,
        Some(Some("vertical")) => SliceMode::Vertical,
        _ => return Err(INVALID_SLICE),
    };
    let fill = match data["fill"].as_str() {
        Some("repeat") => Fill::Repeat,
        Some("stretch") => Fill::Stretch,
        _ => return Err(INVALID_SLICE),
    };
    if data["alpha"] != "source" || data.get("source").is_some() {
        return Err(INVALID_SLICE);
    }
    let scale = [
        data.get("sx").map_or(Ok(1.0), num)?,
        data.get("sy").map_or(Ok(1.0), num)?,
    ];
    Ok((
        Window {
            size,
            scale,
            edges,
            mode,
            fill,
        },
        uv,
    ))
}

fn window(image: &Value, data: &Value) -> Outcome {
    let (window, uv) = read_window(data)?;
    let texture = TextureSize::new(
        pixel_dimension(&image["width"])?,
        pixel_dimension(&image["height"])?,
    )
    .ok_or(INVALID_SLICE)?;
    let geometry = window
        .geometry(texture, uv, WINDOW_LIMITS)
        .map_err(|_| INVALID_SLICE)?;
    let [width, height] = geometry.size.map(f64::from);
    let patches: Vec<_> = geometry
        .patches
        .into_iter()
        .map(|patch| {
            let [x, y] = patch.origin.map(f64::from);
            let [width, height] = patch.size.map(f64::from);
            let [u0, v0, u1, v1] = patch.uv.edges();
            let [repeat_x, repeat_y] = patch.repetitions;
            json!({"x":x,"y":y,"width":width,"height":height,"u0":u0,"v0":v0,"u1":u1,"v1":v1,
            "repeatX":repeat_x,"repeatY":repeat_y,"tiled":window.fill == Fill::Repeat})
        })
        .collect();
    Ok(json!({"width":width,"height":height,"patches":patches}))
}
