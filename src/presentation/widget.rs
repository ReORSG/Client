use super::{Outcome, animation_source::num};
use scene_logic::widget::{Keyframe, Node, State, Track, WidgetError, pose as shared_pose};
use serde_json::{Value, json};

struct NodeInput {
    state: State,
    keyframes: Vec<Keyframe>,
    size: [f64; 2],
    anchor: [f64; 2],
    sprite_size: Option<[f64; 2]>,
    loading_percent: Option<f64>,
    children: Vec<usize>,
}

impl NodeInput {
    fn node(&self) -> Result<Node<'_>, &'static str> {
        Ok(Node {
            state: self.state,
            track: Track::new(&self.keyframes).map_err(|_| "Invalid widget track")?,
            size: self.size,
            anchor: self.anchor,
            sprite_size: self.sprite_size,
            loading_percent: self.loading_percent,
            children: &self.children,
        })
    }
}

fn logical_frame(value: f64) -> Result<u64, &'static str> {
    if (0.0..=(1_u64 << 53) as f64).contains(&value) && value.fract() == 0.0 {
        Ok(value as u64)
    } else {
        Err("Invalid widget timing")
    }
}

fn keyframe(value: &Value) -> Result<Keyframe, &'static str> {
    let field = |name| {
        value
            .get(name)
            .map(|value| num(Some(value), 0.0))
            .transpose()
    };
    Ok(Keyframe {
        frame: logical_frame(num(value.get("frameid"), 0.0)?)?,
        position: [field("positionx")?, field("positiony")?],
        scale: [field("scalex")?, field("scaley")?],
        rotation_degrees: field("rotation")?,
        opacity: field("opacity")?,
        visible: value.get("visible").map(|visible| visible == true),
        linear: num(value.get("tweenType"), 0.0)? == 0.0,
    })
}

fn node_input(node: &Value, frames: &Value) -> Result<NodeInput, &'static str> {
    let base = &node["base"];
    let pair = |value: &Value, x, y, fallback| {
        Ok::<_, &'static str>([num(value.get(x), fallback)?, num(value.get(y), fallback)?])
    };
    Ok(NodeInput {
        state: State {
            position: pair(base, "x", "y", 0.0)?,
            scale: pair(base, "sx", "sy", 1.0)?,
            rotation_degrees: num(base.get("rotation"), 0.0)?,
            opacity: num(base.get("opacity"), 255.0)?,
            visible: base["visible"] == true,
        },
        keyframes: frames
            .as_array()
            .into_iter()
            .flatten()
            .map(keyframe)
            .collect::<Result<_, _>>()?,
        size: pair(node, "width", "height", 1.0)?,
        anchor: pair(node, "ax", "ay", 0.5)?,
        sprite_size: (!node["sprite"].is_null())
            .then(|| pair(&node["sprite"], "width", "height", 1.0))
            .transpose()?,
        loading_percent: (node["kind"] == "LoadingBar")
            .then(|| num(node.get("percent"), 100.0))
            .transpose()?,
        children: node["children"]
            .as_array()
            .ok_or("Invalid widget children")?
            .iter()
            .map(|child| {
                child
                    .as_u64()
                    .and_then(|index| usize::try_from(index).ok())
                    .ok_or("Invalid widget child")
            })
            .collect::<Result<_, _>>()?,
    })
}

pub fn pose(model: &Value, action: &Value, elapsed: f64) -> Outcome {
    let inputs = model["nodes"]
        .as_array()
        .ok_or("Invalid widget nodes")?
        .iter()
        .enumerate()
        .map(|(index, node)| node_input(node, &action["tracks"][index.to_string()]))
        .collect::<Result<Vec<_>, _>>()?;
    let nodes = inputs
        .iter()
        .map(NodeInput::node)
        .collect::<Result<Vec<_>, _>>()?;
    let root = model["tree"]
        .as_u64()
        .and_then(|index| usize::try_from(index).ok())
        .ok_or("Invalid widget root")?;
    let layout = [
        num(model.get("width"), 1280.0)?,
        num(model.get("height"), 720.0)?,
    ];
    let unit = num(action.get("unit"), 1.0 / 60.0)?;
    let duration = logical_frame(num(action.get("duration"), 1.0)?)?;
    let pose = shared_pose(
        &nodes,
        root,
        layout,
        elapsed,
        unit,
        duration,
        action["loop"] == true,
    )
    .map_err(|error| match error {
        WidgetError::InvalidTiming => "Invalid widget timing",
        WidgetError::InvalidTrack => "Invalid widget track",
        WidgetError::InvalidTree => "Invalid widget tree",
        WidgetError::InvalidGeometry => "Invalid widget sprite dimensions",
    })?;
    let draw: Vec<_> = pose
        .draw
        .into_iter()
        .map(|draw| {
            json!({"nodeIndex":draw.node,
        "matrix":draw.matrix.0,"fraction":draw.fraction,"tint":[1.0,1.0,1.0,draw.alpha]})
        })
        .collect();
    Ok(json!({"draw":draw,"finished":pose.finished}))
}
