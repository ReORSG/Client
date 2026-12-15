use super::Outcome;
use crate::serialization::value::number;
use scene_logic::geometry::Viewport;
use scene_logic::scroll::{ScrollViewport, unique_scroll_target};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
#[derive(Deserialize)]
struct View {
    scale: f64,
    cx: f64,
    cy: f64,
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}
#[derive(Deserialize)]
struct Size {
    width: f64,
    height: f64,
}
fn parse<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, &'static str> {
    T::deserialize(v).map_err(|_| "Invalid render geometry")
}
fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid render geometry")
}
fn clip(view: &View, node: &Value) -> Result<Rect, &'static str> {
    let mut r = Rect {
        x: view.left,
        y: view.top,
        width: view.width,
        height: view.height,
    };
    if !node["clip"].is_null() {
        let c: Rect = parse(&node["clip"])?;
        // Scene Y points up; CSS Y points down, so the top edge uses -(y + height).
        let x = r.x.max(view.cx + c.x * view.scale);
        let y = r.y.max(view.cy - (c.y + c.height) * view.scale);
        let right = (r.x + r.width).min(view.cx + (c.x + c.width) * view.scale);
        let bottom = (r.y + r.height).min(view.cy - c.y * view.scale);
        r = Rect {
            x,
            y,
            width: (right - x).max(0.0),
            height: (bottom - y).max(0.0),
        };
    }
    Ok(r)
}
#[derive(Serialize)]
pub(crate) struct DrawPatch {
    pub(crate) vertices: [f64; 24],
    pub(crate) tiled: bool,
    pub(crate) uv: [Value; 4],
}

#[derive(Serialize)]
pub(crate) struct DrawPlan {
    pub(crate) scissor: [f64; 4],
    pub(crate) patches: Vec<DrawPatch>,
}

pub(crate) fn draw_plan(args: &Value) -> Result<Option<DrawPlan>, &'static str> {
    draw(
        &args[0],
        &parse(&args[1])?,
        parse(&args[2])?,
        parse(&args[3])?,
    )
}

fn draw(
    node: &Value,
    view: &View,
    size: Size,
    canvas: Size,
) -> Result<Option<DrawPlan>, &'static str> {
    let clip = clip(view, node)?;
    let m: [f64; 6] = parse(&node["matrix"])?;
    if clip.width == 0.0 || clip.height == 0.0 || m[0] * m[3] - m[1] * m[2] == 0.0 {
        return Ok(None);
    }
    if size.width <= 0.0 || size.height <= 0.0 {
        return Err("Invalid canvas size");
    }
    // Each framebuffer axis is independently rounded from CSS size × device pixel ratio.
    let scale_x = canvas.width / size.width;
    let scale_y = canvas.height / size.height;
    let round = |v: f64| (v + 0.5).floor();
    let left = round(clip.x * scale_x);
    let right = round((clip.x + clip.width) * scale_x);
    let bottom = round((size.height - clip.y - clip.height) * scale_y);
    let top = round((size.height - clip.y) * scale_y);
    // Pixel extents = rounded far edge − rounded near edge.
    let scissor = [left, bottom, right - left, top - bottom];
    let g = &node["geometry"];
    let width = n(&g["width"])?;
    let height = n(&g["height"])?;
    let mut patches = Vec::new();
    for p in g["patches"].as_array().ok_or("Invalid render patches")? {
        let tiled = p["tiled"] == true;
        let u0 = if tiled { 0.0 } else { n(&p["u0"])? };
        let v0 = if tiled { 0.0 } else { n(&p["v0"])? };
        let u1 = n(&p[if tiled { "repeatX" } else { "u1" }])?;
        let v1 = n(&p[if tiled { "repeatY" } else { "v1" }])?;
        let x = n(&p["x"])?;
        let y = n(&p["y"])?;
        let right = x + n(&p["width"])?;
        let bottom = y + n(&p["height"])?;
        let corners = [
            [x, y, u0, v0],
            [right, y, u1, v0],
            [x, bottom, u0, v1],
            [right, bottom, u1, v1],
        ];
        let projected = corners.map(|[x, y, u, v]| {
            let local_x = x - width / 2.0;
            let local_y = height / 2.0 - y;
            let sx = m[0] * local_x + m[2] * local_y + m[4];
            let sy = m[1] * local_x + m[3] * local_y + m[5];
            // CSS -> clip coordinates: x'=2*x/width-1, y'=1-2*y/height; texture UV stays top-down.
            [
                2.0 * (view.cx + sx * view.scale) / size.width - 1.0,
                1.0 - 2.0 * (view.cy - sy * view.scale) / size.height,
                u,
                v,
            ]
        });
        let mut vertices = [0.0; 24];
        for (vertex, index) in vertices
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip([0, 2, 1, 1, 2, 3])
        {
            *vertex = projected[index];
        }
        patches.push(DrawPatch {
            vertices,
            tiled,
            uv: [
                p["u0"].clone(),
                p["v0"].clone(),
                p["u1"].clone(),
                p["v1"].clone(),
            ],
        });
    }
    Ok(Some(DrawPlan { scissor, patches }))
}
fn contains(rect: Rect, x: f64, y: f64) -> bool {
    rect.width > 0.0
        && rect.height > 0.0
        && x >= rect.x
        && x <= rect.x + rect.width
        && y >= rect.y
        && y <= rect.y + rect.height
}
fn hit(node: &Value, view: &View, rect: &Value, client_x: f64, client_y: f64) -> Outcome {
    if node["visible"] == false {
        return Ok(json!(false));
    }
    let x = client_x - n(&rect["left"])?;
    let y = client_y - n(&rect["top"])?;
    let c = clip(view, node)?;
    if !contains(c, x, y) {
        return Ok(json!(false));
    }
    let m: [f64; 6] = parse(&node["matrix"])?;
    let det = m[0] * m[3] - m[1] * m[2];
    if det == 0.0 || view.scale == 0.0 {
        return Ok(json!(false));
    }
    // Invert viewport, then inverse affine matrix = adjugate / determinant.
    let x = (x - view.cx) / view.scale - m[4];
    let y = (view.cy - y) / view.scale - m[5];
    let local_x = (m[3] * x - m[2] * y) / det;
    let local_y = (-m[1] * x + m[0] * y) / det;
    Ok(json!(
        local_x.abs() <= n(&node["geometry"]["width"])? / 2.0
            && local_y.abs() <= n(&node["geometry"]["height"])? / 2.0
    ))
}
fn wheel(a: &Value) -> Outcome {
    let view: View = parse(&a[0])?;
    let viewport = Viewport {
        scale: view.scale,
        center: [view.cx, view.cy],
        origin: [view.left, view.top],
        size: [view.width, view.height],
    };
    let rect = &a[1];
    let point = [n(&a[2])? - n(&rect["left"])?, n(&a[3])? - n(&rect["top"])?];
    if view.scale <= 0.0
        || !viewport
            .surface_clip(None)
            .is_some_and(|rect| rect.contains(point))
    {
        return Ok(Value::Null);
    }
    let mut viewports = BTreeMap::new();
    let mut visible = BTreeMap::new();
    let mut groups = BTreeMap::new();
    for entry in a[6].as_array().ok_or("Invalid scroll groups")? {
        let name = entry[0].as_str().ok_or("Invalid scroll group")?;
        if a[7][name] != true {
            continue;
        }
        let g = &entry[1];
        // Return both deltas to the caller. The view enforces enabled axes when applying them.
        let group = ScrollViewport::new(
            [n(&g["px"])?, n(&g["py"])?],
            [n(&g["width"])?, n(&g["height"])?],
            [true; 2],
        )
        .ok_or("Invalid scroll group")?;
        if viewports.insert(name, group).is_some() {
            return Ok(Value::Null);
        }
        visible.insert(name, true);
        groups.insert(name, g);
    }
    let Some(name) = unique_scroll_target(viewport, point, &viewports, &visible) else {
        return Ok(Value::Null);
    };
    let group = viewports[name];
    let g = groups[name];
    let current = group
        .position([n(&g["x"])?, n(&g["y"])?])
        .ok_or("Invalid scroll offset")?;
    let [x, y] = group
        .wheel(current, viewport, [n(&a[4])?, n(&a[5])?])
        .ok_or("Invalid scroll offset")?
        .offset();
    Ok(json!({"name":name,"x":x,"y":y}))
}
pub fn dispatch(method: &str, a: &Value) -> Outcome {
    match method {
        "viewportHit" => {
            let view: View = parse(&a[0])?;
            let x = n(&a[2])? - n(&a[1]["left"])?;
            let y = n(&a[3])? - n(&a[1]["top"])?;
            Ok(json!(contains(clip(&view, &Value::Null)?, x, y)))
        }
        "draw" => Ok(json!(draw_plan(a)?)),
        "clip" => Ok(json!(clip(&parse(&a[1])?, &a[0])?)),
        "hit" => hit(&a[0], &parse(&a[1])?, &a[2], n(&a[3])?, n(&a[4])?),
        "wheel" => wheel(a),
        "size" => {
            // Physical canvas extent = nearest integer(CSS extent * device pixel ratio).
            let dpr = n(&a[2])?;
            Ok(json!({"width":(n(&a[0])?*dpr+0.5).floor(),"height":(n(&a[1])?*dpr+0.5).floor()}))
        }
        _ => Err("Unknown render operation"),
    }
}
