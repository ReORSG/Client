pub mod animation;
pub mod animation_assets;
mod animation_geometry;
pub mod animation_source;
pub mod atlas;
pub mod attack_effect;
mod button_geometry;
pub mod camera;
pub mod character_motion;
pub mod characters;
pub mod clock;
pub mod geometry;
pub mod model_fingerprint;
pub mod quest;
pub mod quest_hud;
pub mod quest_voice;
pub mod render;
pub mod revival;
pub mod scene_geometry;
pub mod widget;
pub mod widget_source;

use crate::serialization::value::number;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::serialization::value::Outcome;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

pub fn point(value: &Value) -> Option<Point> {
    Some(Point {
        x: number(&value["x"])?,
        y: number(&value["y"])?,
    })
}
pub fn lerp(start: f64, end: f64, p: f64) -> f64 {
    // Linear interpolation = start + (end - start) * normalized elapsed time.
    start + (end - start) * p
}
