use super::Outcome;
use crate::serialization::value::number;
use scene_logic::animation::{DEFAULT_BLEND, blend_factors};
use scene_logic::drawing::{
    ContentBounds, DrawPatch as ScenePatch, Placement, Rect as SceneRect, Surface,
    frontmost_hit_path,
};
use scene_logic::geometry::{Affine, Viewport};
use scene_logic::scroll::{ScrollViewport, last_scroll_target, wheel_delta};
use scene_logic::uv::UvRect;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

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
#[derive(Clone, Copy, Deserialize)]
struct Size {
    width: f64,
    height: f64,
}
#[derive(Clone, Copy, Deserialize)]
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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) atlas: bool,
}

#[derive(Serialize)]
pub(crate) struct DrawPlan {
    pub(crate) scissor: [f64; 4],
    pub(crate) tint: [f64; 4],
    pub(crate) blend: [u16; 2],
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

#[cfg(target_arch = "wasm32")]
pub(crate) fn draw_plans(args: &Value) -> Result<Vec<Option<DrawPlan>>, &'static str> {
    let nodes = args[0].as_array().ok_or("Invalid render nodes")?;
    let view = parse(&args[1])?;
    let size = parse(&args[2])?;
    let canvas = parse(&args[3])?;
    nodes
        .iter()
        .map(|node| draw(node, &view, size, canvas))
        .collect()
}

fn draw(
    node: &Value,
    view: &View,
    size: Size,
    canvas: FramebufferSize,
) -> Result<Option<DrawPlan>, &'static str> {
    if node["visible"] == false {
        return Ok(None);
    }
    let scroll_clip = scene_clip(node)?;
    let viewport = view.viewport();
    if viewport.surface_clip(scroll_clip).is_none() {
        return Ok(None);
    }
    let input = Affine(parse(&node["matrix"])?);
    let draw = if node["drawMatrix"].is_null() {
        input
    } else {
        Affine(parse(&node["drawMatrix"])?)
    };
    if draw.unproject([0.0; 2]).is_none() {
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
    if surface.css.iter().any(|axis| *axis <= 0.0) {
        return Err("Invalid canvas size");
    }
    let g = &node["geometry"];
    let width = n(&g["width"])?;
    let height = n(&g["height"])?;
    let source = g["patches"].as_array().ok_or("Invalid render patches")?;
    let patches = source
        .iter()
        .map(|patch| scene_patch(patch, width, height))
        .collect::<Result<Vec<_>, _>>()?;
    let tint = if node["tint"].is_null() {
        [1.0; 4]
    } else {
        parse(&node["tint"])?
    };
    if !tint.iter().all(|value| (0.0..=1.0).contains(value)) {
        return Err("Invalid render tint");
    }
    let blend = if node["blend"].is_null() {
        DEFAULT_BLEND
    } else {
        let [source, destination] = parse::<[f64; 2]>(&node["blend"])?;
        blend_factors(source, destination).ok_or("Invalid render blend factor")?
    };
    let placement = sprite_placement(draw, input, [width, height], scroll_clip);
    Ok(placement
        .draw_plan(viewport, surface, &patches)
        .map(|plan| DrawPlan {
            scissor: plan.scissor,
            tint,
            blend,
            patches: plan
                .quads
                .into_iter()
                .zip(source)
                .map(|(quad, patch)| {
                    let mut vertices = [0.0; 24];
                    let mut corners = quad.vertices;
                    if patch["atlasRotated"] == true {
                        let [u0, v0, u1, v1] = quad.uv.edges();
                        // Inverse of clockwise unpacking: upright (x,y) samples packed (1-y,x).
                        for (vertex, [u, v]) in corners.iter_mut().zip([
                            [u1, v0],
                            [u0, v0],
                            [u1, v1],
                            [u1, v1],
                            [u0, v0],
                            [u0, v1],
                        ]) {
                            vertex[2] = u;
                            vertex[3] = v;
                        }
                    }
                    vertices.copy_from_slice(corners.as_flattened());
                    DrawPatch {
                        vertices,
                        tiled: quad.tiled,
                        // The shader samples this rectangle in the original authored direction.
                        uv: ["u0", "v0", "u1", "v1"].map(|key| patch[key].clone()),
                        atlas: patch["atlas"] == true,
                    }
                })
                .collect(),
        }))
}

fn scene_patch(patch: &Value, width: f64, height: f64) -> Result<ScenePatch, &'static str> {
    let [u0, v0, u1, v1] = [
        n(&patch["u0"])?,
        n(&patch["v0"])?,
        n(&patch["u1"])?,
        n(&patch["v1"])?,
    ];
    let flip_x = u0 > u1;
    let uv = UvRect::new([u0.min(u1), v0, u0.max(u1), v1]).ok_or("Invalid render UV")?;
    let patch_width = n(&patch["width"])?;
    let patch_height = n(&patch["height"])?;
    Ok(ScenePatch {
        texture: 0,
        local: SceneRect {
            // Translate top-left patch coordinates into the centered, Y-up sprite space.
            origin: [
                n(&patch["x"])? - width / 2.0,
                height / 2.0 - n(&patch["y"])? - patch_height,
            ],
            size: [patch_width, patch_height],
        },
        uv,
        flip_x: flip_x && patch["tiled"] != true,
        repeat: if patch["tiled"] == true {
            Some([n(&patch["repeatX"])?, n(&patch["repeatY"])?])
        } else {
            None
        },
    })
}
fn surface_point(origin: &Value, x: &Value, y: &Value) -> Result<[f64; 2], &'static str> {
    Ok([n(x)? - n(&origin["left"])?, n(y)? - n(&origin["top"])?])
}

fn hit(node: &Value, view: Viewport, point: [f64; 2]) -> Result<bool, &'static str> {
    Ok(hit_placement(node)?.is_some_and(|placement| placement.hit(view, point)))
}

fn hit_placement(node: &Value) -> Result<Option<Placement>, &'static str> {
    if node["visible"] == false {
        return Ok(None);
    }
    let size = [
        n(&node["geometry"]["width"])?,
        n(&node["geometry"]["height"])?,
    ];
    let matrix = Affine(parse(&node["matrix"])?);
    Ok(Some(sprite_placement(
        matrix,
        matrix,
        size,
        scene_clip(node)?,
    )))
}

fn sprite_placement(
    draw: Affine,
    input: Affine,
    size: [f64; 2],
    scroll_clip: Option<SceneRect>,
) -> Placement {
    Placement {
        draw,
        input,
        local_bounds: SceneRect {
            // The local rectangle is centered on the sprite origin.
            origin: size.map(|extent| -extent / 2.0),
            size,
        },
        scroll_clip,
        visible: true,
        enabled: true,
    }
}

fn hit_path(a: &Value) -> Outcome {
    let view = parse::<View>(&a[1])?.viewport();
    let [left, top] = [n(&a[2]["left"])?, n(&a[2]["top"])?];
    let mut points: Vec<[f64; 2]> = parse(&a[3])?;
    let Some(placement) = hit_placement(&a[0])? else {
        return Ok(json!(false));
    };
    // The renderer receives browser coordinates while SceneLogic uses the canvas surface.
    for [x, y] in &mut points {
        *x -= left;
        *y -= top;
    }
    Ok(json!(
        frontmost_hit_path(std::iter::once(((), &placement)), view, &points).is_some()
    ))
}

fn hits(nodes: &Value, view: Viewport, point: [f64; 2]) -> Outcome {
    let nodes = nodes.as_array().ok_or("Invalid render nodes")?;
    let mut indices = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        if hit(node, view, point)? {
            indices.push(index);
        }
    }
    Ok(json!(indices))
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
    let mut groups = Vec::new();
    for entry in a[6].as_array().ok_or("Invalid scroll groups")? {
        let name = entry[0].as_str().ok_or("Invalid scroll group")?;
        if a[7][name] != true {
            continue;
        }
        let g = &entry[1];
        let group = ScrollViewport::new(
            [n(&g["px"])?, n(&g["py"])?],
            [n(&g["width"])?, n(&g["height"])?],
            [g["scroll_x"] == true, g["scroll_y"] == true],
        )
        .ok_or("Invalid scroll group")?;
        groups.push(((name, g, group), group));
    }
    let Some((name, g, group)) = last_scroll_target(viewport, point, groups.iter().copied()) else {
        return Ok(Value::Null);
    };
    let current = group
        .position([n(&g["x"])?, n(&g["y"])?])
        .ok_or("Invalid scroll offset")?;
    let Some(delta) = wheel_delta(
        group.axes,
        [n(&a[4])?, n(&a[5])?],
        parse(&a[8])?,
        a[9] == true,
    ) else {
        return Ok(Value::Null);
    };
    let mut content = ContentBounds::default();
    for node in a[10].as_array().ok_or("Invalid scroll content")? {
        if node[0] != name {
            continue;
        }
        let mut matrix = Affine(parse(&node[1])?);
        // Undo the current scroll translation to measure original content bounds.
        let [x, y] = current.offset();
        matrix.0[4] += x;
        matrix.0[5] -= y;
        let size: [f64; 2] = parse(&node[2])?;
        // Sprite geometry is centered on its local origin.
        let rect = SceneRect {
            origin: size.map(|extent| -extent / 2.0),
            size,
        };
        content
            .include_transformed(rect, matrix)
            .map_err(|_| "Invalid scroll content")?;
    }
    let [x, y] = group
        .move_offset(
            current,
            delta,
            content.rect().map_err(|_| "Invalid scroll content")?,
        )
        .ok_or("Invalid scroll offset")?
        .offset();
    Ok(json!({"name":name,"x":x,"y":y}))
}

fn character_list_layout(a: &Value) -> Outcome {
    use scene_logic::geometry::SCENE_WIDTH;

    const COLUMNS: usize = 6;
    let frame = &a[0];
    let [a11, a21, a12, a22, x, y]: [f64; 6] = parse(&frame["matrix"])?;
    let size: Size = parse(&frame["geometry"])?;
    let clip: Rect = parse(&frame["clip"])?;
    let count: usize = parse(&a[1])?;
    let requested = n(&a[2])?;
    // The axis-aligned frame extent is the absolute linear transform times its local extent.
    let width = a11.abs() * size.width + a12.abs() * size.height;
    let height = a21.abs() * size.width + a22.abs() * size.height;
    if ![width, height, clip.width, clip.height]
        .iter()
        .all(|v| v.is_finite() && *v > 0.0)
    {
        return Err("Invalid character list geometry");
    }
    let scene_left = -SCENE_WIDTH / 2.0;
    let scene_right = SCENE_WIDTH / 2.0;
    let first_left = x - width / 2.0;
    let first_right = x + width / 2.0;
    // Mirror the first frame's right edge: x6 = L + (R - r1), then divide x6 - x1 into five steps.
    let last_left = scene_left + (scene_right - first_right);
    let column_step = (last_left - first_left) / (COLUMNS - 1) as f64;
    let rows = count.div_ceil(COLUMNS);
    let top = y + height / 2.0;
    // Maximum upward translation brings the bottom of the last row to the clip bottom.
    let maximum = if rows == 0 {
        0.0
    } else {
        (clip.y - (top - rows as f64 * height)).max(0.0)
    };
    let offset = requested.clamp(0.0, maximum);
    // Only rows whose translated vertical extent intersects the clip need resources.
    let first = (((top + offset - (clip.y + clip.height)) / height)
        .floor()
        .max(0.0) as usize)
        .min(rows);
    let end = (((top + offset - clip.y) / height).ceil().max(0.0) as usize).min(rows);
    let cards: Vec<_> = (first * COLUMNS..(end * COLUMNS).min(count))
        .map(|index| {
            (
                index,
                (index % COLUMNS) as f64 * column_step,
                offset - (index / COLUMNS) as f64 * height,
            )
        })
        .collect();
    Ok(json!({"offset":offset,"cards":cards}))
}
pub fn dispatch(method: &str, a: &Value) -> Outcome {
    match method {
        "overlayOutside" => {
            let options: scene_logic::document::OverlayOptions = parse(&a[0])?;
            if !options.valid() {
                return Err("Invalid overlay options");
            }
            let view: View = parse(&a[1])?;
            let point = surface_point(&a[2], &a[3], &a[4])?;
            if !view
                .viewport()
                .surface_clip(None)
                .is_some_and(|rect| rect.contains(point))
            {
                return Ok(json!(false));
            }
            Ok(json!(
                view.viewport()
                    .surface_to_scene(point)
                    .is_some_and(|logical| options.outside(logical))
            ))
        }
        "overlayDim" => {
            const OVERLAY_DIM_ALPHA: f64 = 0.60;
            use scene_logic::geometry::{SCENE_HEIGHT, SCENE_WIDTH};
            Ok(
                json!({"matrix":[1,0,0,1,0,0],"geometry":{"width":SCENE_WIDTH,"height":SCENE_HEIGHT,
                "patches":[{"x":0,"y":0,"width":SCENE_WIDTH,"height":SCENE_HEIGHT,"u0":0,"v0":0,"u1":1,"v1":1}]},"tint":[0,0,0,OVERLAY_DIM_ALPHA]}),
            )
        }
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
        "hit" | "hits" => {
            let view = parse::<View>(&a[1])?.viewport();
            let point = surface_point(&a[2], &a[3], &a[4])?;
            if method == "hit" {
                Ok(json!(hit(&a[0], view, point)?))
            } else {
                hits(&a[0], view, point)
            }
        }
        "hitPath" => hit_path(a),
        "wheel" => wheel(a),
        "characterListLayout" => character_list_layout(a),
        "characterListWheel" => Ok(json!(
            wheel_delta([false, true], [n(&a[0])?, n(&a[1])?], parse(&a[2])?, false)
                .map_or(0.0, |delta| -delta[1])
        )),
        "size" => {
            let surface = Surface::from_css([n(&a[0])?, n(&a[1])?], n(&a[2])?)
                .ok_or("Invalid canvas size")?;
            let [width, height] = surface.framebuffer;
            Ok(json!({"width":width,"height":height}))
        }
        _ => Err("Unknown render operation"),
    }
}
