use super::Outcome;
use crate::serialization::value::number;
use scene_logic::asset::{ImageSource, PathUse};
use scene_logic::document::{
    VisualError, WindowBinding, button_appearance, button_render_sources, image_source, placement,
    visual_sources,
};
use scene_logic::drawing::Rect;
use scene_logic::edit::Kind;
use scene_logic::geometry::{Affine, SCENE_HEIGHT, SCENE_WIDTH, Viewport};
use scene_logic::uv::{TextureSize, UvRect};
use scene_logic::window::{Fill, OutputLimits, SCALE_RANGE, SliceMode, Window};
use serde_json::{Value, json};
use std::borrow::Cow;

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
            let rect = Rect {
                origin: [num(&a["x"])?, num(&a["y"])?],
                size: [num(&a["width"])?, num(&a["height"])?],
            };
            Ok(json!(rect.contains([num(&args[1])?, num(&args[2])?])))
        }
        "imageGeometry" => image(a, &args[1]),
        "loadingGauge" => loading_gauge(a, num(&args[1])?),
        "textRaster" => {
            use scene_logic::text::{Raster, RasterBudget};
            let bounds: [f64; 4] =
                serde_json::from_value(a.clone()).map_err(|_| "Invalid Scene text bounds")?;
            let raster =
                Raster::from_measured_bounds(bounds).map_err(|_| "Invalid Scene text raster")?;
            let pixels = args[1].as_u64().ok_or("Invalid Scene text raster budget")?;
            let mut budget = RasterBudget::from_reserved_pixels(pixels)
                .map_err(|_| "Invalid Scene text raster budget")?;
            budget
                .reserve(raster)
                .map_err(|_| "Scene text raster budget exceeded")?;
            Ok(
                json!({"size":raster.size,"drawOrigin":raster.draw_origin,"pixels":budget.reserved_pixels()}),
            )
        }
        "buttonGeometry" => super::button_geometry::compose(a, &args[1], &args[2]),
        "sceneButtonGeometry" => super::button_geometry::compose_authored(a, &args[1], &args[2]),
        "imageStateSources" => Ok(json!(image_state_sources(
            a.as_str().ok_or("Invalid Scene image kind")?,
            &args[1],
        )?)),
        "backgroundGeometry" => background(a),
        "windowGeometry" => window(a, &args[1]),
        "windowLayers" => window_layers(a, &args[1]),
        "portraitRect" => super::geometry::portrait_rect(a, &args[1], &args[2]),
        _ => Err("unknown scene geometry operation"),
    }
}

fn loading_gauge(geometry: &Value, fraction: f64) -> Outcome {
    let [patch] = geometry["patches"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
    else {
        return Err("Invalid loading gauge geometry");
    };
    let progress = fraction.clamp(0.0, 1.0);
    let mut clipped = patch.clone();
    // Visible width and sampled UV span both equal their original extent times progress.
    clipped["width"] = json!(num(&patch["width"])? * progress);
    let left = num(&patch["u0"])?;
    clipped["u1"] = json!(left + (num(&patch["u1"])? - left) * progress);
    let mut result = geometry.clone();
    result["patches"] = json!([clipped]);
    Ok(result)
}

type ImageStateSources<'a> = Vec<(&'static str, Vec<Cow<'a, Value>>)>;

pub(crate) fn image_state_sources<'a>(
    kind: &str,
    data: &'a Value,
) -> Result<ImageStateSources<'a>, &'static str> {
    let (states, sources) = match kind {
        "window" => {
            let sources =
                scene_logic::document::window_render_sources(data).map_err(|_| INVALID_SLICE)?;
            return Ok(vec![(
                "normal",
                sources.into_iter().map(Cow::Owned).collect(),
            )]);
        }
        "button" => {
            button_appearance(data, PathUse::Runtime).map_err(|error| match error {
                VisualError::Field("state") => "expected idle and on push states",
                VisualError::Field("uv") => "Missing Scene image state",
                _ => "Invalid Scene button appearance",
            })?;
            (
                ["idle", "on push"],
                button_render_sources(data).map_err(|_| "expected idle and on push states")?,
            )
        }
        "toggle button" => {
            visual_sources(Kind::Toggle, data, PathUse::Runtime).map_err(|error| match error {
                VisualError::Field("state" | "uv") => "Missing Scene image state",
                _ => "Invalid Scene toggle appearance",
            })?;
            (
                ["off", "on"],
                ["off", "on"].map(|state| [data["state"].get(state), None, None]),
            )
        }
        _ => return Ok(vec![("normal", vec![Cow::Borrowed(data)])]),
    };
    Ok(states
        .into_iter()
        .zip(sources)
        .map(|(state, parts)| {
            (
                state,
                parts.into_iter().flatten().map(Cow::Borrowed).collect(),
            )
        })
        .collect())
}

pub(crate) fn transform(data: &Value, scale_in_geometry: bool) -> Outcome {
    let placement = placement(data).map_err(|error| match error {
        VisualError::Field("flip_x" | "flip_y") => "scene_definition_error: invalid transform",
        _ => "scene_definition_error: invalid geometry",
    })?;
    if scale_in_geometry
        && placement
            .scale
            .iter()
            .any(|scale| !SCALE_RANGE.contains(scale))
    {
        return Err("scene_definition_error: invalid scale");
    }
    let matrix = placement
        .matrix(scale_in_geometry)
        .ok_or("scene_definition_error: invalid transform")?;
    Ok(json!(matrix.0))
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
    let uv = if data.get("file").is_some() || data.get("source").is_some() {
        match image_source(data, PathUse::Runtime, false)
            .map_err(|_| "scene_definition_error: invalid image source")?
        {
            ImageSource::File { uv, .. } => uv.unwrap_or(UvRect::FULL),
            ImageSource::PlistSprite { .. } => UvRect::FULL,
        }
    } else {
        uv_rect(data.get("uv").filter(|uv| !uv.is_null()))?
    };
    let invalid_size = "scene_definition_error: invalid image size";
    let width = pixel_dimension(&image["width"]).map_err(|_| invalid_size)?;
    let height = pixel_dimension(&image["height"]).map_err(|_| invalid_size)?;
    let texture = TextureSize::new(width, height).ok_or(invalid_size)?;
    let crop = uv
        .pixels(texture)
        .ok_or("scene_definition_error: invalid UV crop")?;
    let [width, height] = crop.size().map(f64::from);
    let [u0, v0, u1, v1] = crop
        .normalized(texture)
        .ok_or("scene_definition_error: invalid UV crop")?
        .edges();
    Ok(
        json!({"width":width,"height":height,"patches":[{"x":0,"y":0,"width":width,"height":height,"u0":u0,"v0":v0,"u1":u1,"v1":v1}]}),
    )
}

fn background(image: &Value) -> Outcome {
    let invalid_size = "scene_definition_error: invalid background size";
    let width = pixel_dimension(&image["width"]).map_err(|_| invalid_size)?;
    let height = pixel_dimension(&image["height"]).map_err(|_| invalid_size)?;
    let texture = TextureSize::new(width, height).ok_or(invalid_size)?;
    let [u0, v0, u1, v1] = UvRect::background_cover(texture).edges();
    Ok(json!({"width":SCENE_WIDTH,"height":SCENE_HEIGHT,"patches":[
        {"x":0,"y":0,"width":SCENE_WIDTH,"height":SCENE_HEIGHT,"u0":u0,"v0":v0,"u1":u1,"v1":v1}
    ]}))
}

const INVALID_SLICE: &str = "scene_definition_error: invalid slice";

// Client renders slice patches directly and does not allocate a raster of the output size.
const WINDOW_LIMITS: OutputLimits = OutputLimits::UNBOUNDED;

fn window_binding(data: &Value) -> Result<WindowBinding<'_>, &'static str> {
    WindowBinding::parse(data, PathUse::Runtime, WINDOW_LIMITS).map_err(|_| INVALID_SLICE)
}

pub(crate) fn scene_window_matrix(data: &Value) -> Outcome {
    let matrix = window_binding(data)?
        .placement
        .matrix(true)
        .ok_or(INVALID_SLICE)?;
    Ok(json!(matrix.0))
}

pub(super) fn pixel_dimension(value: &Value) -> Result<u32, &'static str> {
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
    let texture = TextureSize::new(
        pixel_dimension(&image["width"])?,
        pixel_dimension(&image["height"])?,
    )
    .ok_or(INVALID_SLICE)?;
    let authored_sources = ["file", "slice_source_mode", "slice_sources", "edge_files"]
        .into_iter()
        .any(|field| data.get(field).is_some());
    let geometry = if authored_sources {
        let binding = window_binding(data)?;
        binding.geometry(texture, WINDOW_LIMITS)
    } else {
        // Geometry-only requests can supply already-resolved texture dimensions.
        let (window, uv) = read_window(data)?;
        window.geometry(texture, uv, WINDOW_LIMITS)
    };
    let geometry = geometry.map_err(|_| INVALID_SLICE)?;
    let [width, height] = geometry.size.map(f64::from);
    let patches: Vec<_> = geometry.patches.into_iter().map(window_patch).collect();
    Ok(json!({"width":width,"height":height,"patches":patches}))
}

fn window_layers(images: &Value, data: &Value) -> Outcome {
    let binding = window_binding(data)?;
    let textures = images
        .as_array()
        .ok_or(INVALID_SLICE)?
        .iter()
        .map(|image| {
            TextureSize::new(
                pixel_dimension(&image["width"])?,
                pixel_dimension(&image["height"])?,
            )
            .ok_or(INVALID_SLICE)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let [width, height] = binding
        .window
        .output_size(WINDOW_LIMITS)
        .map_err(|_| INVALID_SLICE)?;
    let layers = binding
        .layers(&textures, WINDOW_LIMITS)
        .map_err(|_| INVALID_SLICE)?
        .into_iter()
        .map(|(index, patch)| json!([index, window_patch(patch)]))
        .collect::<Vec<_>>();
    Ok(json!({"width":width,"height":height,"layers":layers}))
}

fn window_patch(patch: scene_logic::window::Patch) -> Value {
    let [x, y] = patch.origin.map(f64::from);
    let [width, height] = patch.size.map(f64::from);
    let [u0, v0, u1, v1] = patch.uv.edges();
    let [repeat_x, repeat_y] = patch.repetitions;
    json!({"x":x,"y":y,"width":width,"height":height,"u0":u0,"v0":v0,"u1":u1,"v1":v1,
        "repeatX":repeat_x,"repeatY":repeat_y,"tiled":patch.repetitions != [1.0; 2]})
}
