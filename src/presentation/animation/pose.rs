use super::{active_key, n, transform};
use crate::presentation::Outcome;
use scene_logic::animation::{
    ARMATURE_FPS, Bone, DEFAULT_BLEND, DrawProperties, Keyframe, Timeline, Transform,
    blend_factors, pose_at as shared_pose, sample_frame,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

struct SampledBone {
    parent: Option<usize>,
    rest: Transform,
    display: i32,
    keys: Vec<Keyframe>,
}

fn display_index(value: &Value) -> i32 {
    value
        .as_f64()
        .filter(|value| value.fract() == 0.0 && (0.0..=f64::from(i32::MAX)).contains(value))
        .map_or(-1, |value| value as i32)
}

fn sampled_frame(value: &Value) -> Result<Keyframe, &'static str> {
    let mut color = [255.0; 4];
    if let Some(channels) = value.get("color") {
        for (index, channel) in color.iter_mut().enumerate() {
            *channel = n(&channels[index])?;
        }
    }
    let source = value
        .get("bd_src")
        .map(n)
        .transpose()?
        .unwrap_or(f64::from(DEFAULT_BLEND[0]));
    let destination = value
        .get("bd_dst")
        .map(n)
        .transpose()?
        .unwrap_or(f64::from(DEFAULT_BLEND[1]));
    let blend = blend_factors(source, destination).ok_or("Invalid armature blend factor")?;
    Ok(Keyframe {
        frame: n(&value["fi"])?,
        transform: transform(value)?,
        color,
        display: value
            .get("dI")
            .filter(|display| !display.is_null())
            .map(display_index),
        tween: None,
        draw: DrawProperties {
            z: value.get("z").map(n).transpose()?.unwrap_or(0.0),
            blend,
        },
    })
}

fn pose_keys(frames: &Value, at: f64) -> Result<Vec<Keyframe>, &'static str> {
    let Some(keys) = frames.as_array().filter(|keys| !keys.is_empty()) else {
        return Ok(Vec::new());
    };
    let index = active_key(keys, at)?;
    let start = &keys[index];
    let mut first = sampled_frame(start)?;
    let Some(end) = keys
        .get(index + 1)
        .filter(|_| start["tweenFrame"] == true && at > first.frame)
    else {
        return Ok(vec![first]);
    };
    first.tween = Some(n(&start["twE"])?);
    Ok(vec![first, sampled_frame(end)?])
}

fn sample_bones(
    bones: &[Value],
    movement: &Value,
    at: f64,
) -> Result<Vec<SampledBone>, &'static str> {
    let mut names = BTreeMap::new();
    let mut sampled = Vec::with_capacity(bones.len());
    for (index, bone) in bones.iter().enumerate() {
        let name = bone["name"].as_str().ok_or("Missing bone name")?;
        let parent = bone["parent"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(|parent| names.get(parent).copied().ok_or("Unknown bone parent"))
            .transpose()?;
        sampled.push(SampledBone {
            parent,
            rest: transform(bone)?,
            display: display_index(&bone["dI"]),
            keys: pose_keys(&movement["timelines"][name]["frames"], at)?,
        });
        names.insert(name, index);
    }
    Ok(sampled)
}

fn particle_interval(
    bone: &Value,
    movement: &Value,
    at: f64,
) -> Result<Option<[f64; 2]>, &'static str> {
    let frames =
        &movement["timelines"][bone["name"].as_str().ok_or("Missing bone name")?]["frames"];
    let keys = frames
        .as_array()
        .into_iter()
        .flatten()
        .map(|key| {
            Ok(Keyframe {
                frame: n(&key["fi"])?,
                display: key.get("dI").map(display_index),
                transform: Transform::default(),
                color: [255.0; 4],
                tween: None,
                draw: DrawProperties::default(),
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    let display_count = bone["displays"]
        .as_array()
        .ok_or("Invalid bone displays")?
        .len();
    Ok(Timeline::from_legacy_export(&keys)
        .map_err(|_| "Invalid particle display timeline")?
        .visible_since(at, display_index(&bone["dI"]), display_count)
        .map(|start| [at, start]))
}

pub(crate) fn pose(armature: &Value, movement: &Value, elapsed: f64) -> Outcome {
    let duration = n(&movement["duration"])?;
    if duration < 1.0 {
        return Err("Invalid movement duration");
    }
    let looping = movement["loop"] == true;
    let sample = sample_frame(elapsed, ARMATURE_FPS, duration, looping)
        .map_err(|_| "Invalid animation time")?;
    let at = sample.frame;
    let completed = sample.completed_first_cycle;
    let bones = armature["ordered"]
        .as_array()
        .ok_or("Invalid armature bones")?;
    let sampled = sample_bones(bones, movement, at)?;
    let input = sampled
        .iter()
        .map(|bone| {
            Ok(Bone {
                parent: bone.parent,
                rest: bone.rest,
                display: bone.display,
                timeline: Timeline::new(&bone.keys).map_err(|_| "Invalid animation timeline")?,
            })
        })
        .collect::<Result<Vec<_>, &str>>()?;
    let order = armature["order"].as_array().ok_or("Invalid bone order")?;
    let mut draw = Vec::new();
    for (index, (bone, pose)) in bones
        .iter()
        .zip(shared_pose(&input, at).map_err(|_| "Invalid armature pose")?)
        .enumerate()
    {
        let Some(display_index) = pose.display else {
            continue;
        };
        let Some(display) = bone["displays"].get(display_index as usize) else {
            continue;
        };
        let (matrix, particle) = match display["type"].as_f64() {
            Some(0.0) => (
                pose.matrix.compose(transform(&display["skin"])?.matrix()),
                None,
            ),
            Some(2.0) => (pose.matrix, particle_interval(bone, movement, at)?),
            _ => continue,
        };
        let z = n(&bone["z"])? + pose.draw.z;
        let rank = order.iter().position(|name| *name == bone["name"]);
        draw.push((
            z,
            rank,
            json!({"boneIndex":index,"displayIndex":display_index,"matrix":matrix.0,
            "z":z,"tint":pose.tint,"blend":pose.draw.blend,"particle":particle}),
        ));
    }
    draw.sort_by(|(a_z, a_rank, _), (b_z, b_rank, _)| a_z.total_cmp(b_z).then(a_rank.cmp(b_rank)));
    let draw: Vec<_> = draw.into_iter().map(|(_, _, node)| node).collect();
    Ok(json!({"draw":draw,"finished":!looping && completed,
        "loopCompleted":looping && completed}))
}
