use super::{active_key, n, transform};
use crate::presentation::Outcome;
use scene_logic::animation::{
    ARMATURE_FPS, Bone, DrawProperties, Keyframe, Timeline, Transform, logical_frame,
    pose as shared_pose,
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
    let blend = |key, default| {
        let factor = value.get(key).map(n).transpose()?.unwrap_or(default);
        if factor.fract() != 0.0 || !(0.0..=f64::from(u16::MAX)).contains(&factor) {
            return Err("Invalid armature blend factor");
        }
        Ok(factor as u16)
    };
    Ok(Keyframe {
        frame: 0.0,
        transform: transform(value)?,
        color,
        display: value
            .get("dI")
            .filter(|display| !display.is_null())
            .map(display_index),
        tween: None,
        draw: DrawProperties {
            z: value.get("z").map(n).transpose()?.unwrap_or(0.0),
            blend: [blend("bd_src", 770.0)?, blend("bd_dst", 771.0)?],
        },
    })
}

fn pose_keys(
    frames: &Value,
    at: f64,
    shared_frame: Option<u32>,
) -> Result<Vec<Keyframe>, &'static str> {
    let Some(keys) = frames.as_array().filter(|keys| !keys.is_empty()) else {
        return Ok(Vec::new());
    };
    let index = active_key(keys, at)?;
    let start = &keys[index];
    let mut first = sampled_frame(start)?;
    let Some(end) = keys.get(index + 1).filter(|_| start["tweenFrame"] == true) else {
        return Ok(vec![first]);
    };
    let start_frame = n(&start["fi"])?;
    let end_frame = n(&end["fi"])?;
    first.tween = Some(n(&start["twE"])?);
    let mut second = sampled_frame(end)?;
    if shared_frame.is_some() {
        first.frame = start_frame;
        second.frame = end_frame;
    } else {
        if at <= start_frame {
            return Ok(vec![first]);
        }
        // Sampling at 1 with keys at 0 and (end - start) / (at - start)
        // preserves interpolation progress when the authored frame is not a u32.
        let end_time = (end_frame - start_frame) / (at - start_frame);
        if end_time == f64::INFINITY {
            return Ok(vec![first]);
        }
        if !end_time.is_finite() || end_time <= 0.0 {
            return Err("Invalid animation timeline");
        }
        second.frame = end_time.max(1.0);
        second.display = first.display;
        second.draw = first.draw;
    }
    Ok(vec![first, second])
}

fn sample_bones(
    bones: &[Value],
    movement: &Value,
    at: f64,
    shared_frame: Option<u32>,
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
            keys: pose_keys(&movement["timelines"][name]["frames"], at, shared_frame)?,
        });
        names.insert(name, index);
    }
    Ok(sampled)
}

pub(crate) fn pose(armature: &Value, movement: &Value, elapsed: f64) -> Outcome {
    let duration = n(&movement["duration"])?;
    if duration < 1.0 {
        return Err("Invalid movement duration");
    }
    let looping = movement["loop"] == true;
    let at = logical_frame(elapsed, ARMATURE_FPS, duration, looping)
        .map_err(|_| "Invalid animation time")?;
    // The completion boundary uses the unclamped logical frame.
    let completed = (elapsed * ARMATURE_FPS).floor() >= duration;
    let bones = armature["ordered"]
        .as_array()
        .ok_or("Invalid armature bones")?;
    let shared_frame =
        (at.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(&at)).then_some(at as u32);
    let sampled = sample_bones(bones, movement, at, shared_frame)?;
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
        .zip(shared_pose(&input, shared_frame.unwrap_or(1)).map_err(|_| "Invalid armature pose")?)
        .enumerate()
    {
        let Some(display_index) = pose.display else {
            continue;
        };
        let Some(display) = bone["displays"].get(display_index as usize) else {
            continue;
        };
        let z = n(&bone["z"])? + pose.draw.z;
        let rank = order.iter().position(|name| *name == bone["name"]);
        let matrix = pose.matrix.compose(transform(&display["skin"])?.matrix()).0;
        draw.push((
            z,
            rank,
            json!({"boneIndex":index,"displayIndex":display_index,"matrix":matrix,
            "z":z,"tint":pose.tint,"blend":pose.draw.blend}),
        ));
    }
    draw.sort_by(|(a_z, a_rank, _), (b_z, b_rank, _)| a_z.total_cmp(b_z).then(a_rank.cmp(b_rank)));
    let draw: Vec<_> = draw.into_iter().map(|(_, _, node)| node).collect();
    Ok(json!({"draw":draw,"finished":!looping && completed,
        "loopCompleted":looping && completed}))
}
