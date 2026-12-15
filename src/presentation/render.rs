use super::Outcome;
use crate::serialization::value::number;
use scene_logic::drawing::{Placement, Rect as SceneRect, Surface};
use scene_logic::geometry::{Affine, Viewport};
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
impl View {
    fn viewport(&self) -> Viewport {
        Viewport {
            scale: self.scale,
            center: [self.cx, self.cy],
            origin: [self.left, self.top],
            size: [self.width, self.height],
        }
    }
}
#[derive(Deserialize)]
struct Size {
    width: f64,
    height: f64,
}
#[derive(Deserialize)]
struct FramebufferSize {
    width: u32,
    height: u32,
}
fn parse<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, &'static str> {
    T::deserialize(v).map_err(|_| "Invalid render geometry")
}
fn n(v: &Value) -> Result<f64, &'static str> {
    number(v).ok_or("Invalid render geometry")
}
fn scene_clip(node: &Value) -> Result<Option<SceneRect>, &'static str> {
    if node["clip"].is_null() {
        return Ok(None);
    }
    let c: Rect = parse(&node["clip"])?;
    Ok(Some(SceneRect {
        origin: [c.x, c.y],
        size: [c.width, c.height],
    }))
}

fn clip(view: &View, node: &Value) -> Result<Option<SceneRect>, &'static str> {
    Ok(view.viewport().surface_clip(scene_clip(node)?))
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
    canvas: FramebufferSize,
) -> Result<Option<DrawPlan>, &'static str> {
    let Some(clip) = clip(view, node)? else {
        return Ok(None);
    };
    let [width, height] = clip.size;
    let m: [f64; 6] = parse(&node["matrix"])?;
    let viewport = view.viewport();
    if width == 0.0 || height == 0.0 || m[0] * m[3] - m[1] * m[2] == 0.0 {
        return Ok(None);
    }
    // A fractional CSS extent can round down to an empty framebuffer axis.
    if canvas.width == 0 || canvas.height == 0 {
        return Ok(None);
    }
    let surface = Surface {
        css: [size.width, size.height],
        framebuffer: [canvas.width, canvas.height],
    };
    let scissor = surface.scissor(clip).ok_or("Invalid canvas size")?;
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
            let [x, y] = viewport.scene_to_surface(Affine(m).project([local_x, local_y]));
            // CSS -> clip coordinates: x'=2*x/width-1, y'=1-2*y/height; texture UV stays top-down.
            [
                2.0 * x / size.width - 1.0,
                1.0 - 2.0 * y / size.height,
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
fn hit(node: &Value, view: &View, rect: &Value, client_x: f64, client_y: f64) -> Outcome {
    if node["visible"] == false {
        return Ok(json!(false));
    }
    let x = client_x - n(&rect["left"])?;
    let y = client_y - n(&rect["top"])?;
    let [width, height] = [
        n(&node["geometry"]["width"])?,
        n(&node["geometry"]["height"])?,
    ];
    let matrix = Affine(parse(&node["matrix"])?);
    let placement = Placement {
        draw: matrix,
        input: matrix,
        local_bounds: SceneRect {
            // The local rectangle is centered on the sprite origin.
            origin: [-width / 2.0, -height / 2.0],
            size: [width, height],
        },
        scroll_clip: scene_clip(node)?,
        visible: true,
        enabled: true,
    };
    Ok(json!(placement.hit(view.viewport(), [x, y])))
}
fn wheel(a: &Value) -> Outcome {
    let view: View = parse(&a[0])?;
    let viewport = view.viewport();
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
            Ok(json!(
                view.viewport()
                    .surface_clip(None)
                    .is_some_and(|rect| rect.contains([x, y]))
            ))
        }
        "draw" => Ok(json!(draw_plan(a)?)),
        "clip" => Ok(clip(&parse(&a[1])?, &a[0])?.map_or(Value::Null, |rect| {
            let [x, y] = rect.origin;
            let [width, height] = rect.size;
            json!(Rect {
                x,
                y,
                width,
                height
            })
        })),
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
