use super::View;
use crate::presentation::animation::read_matrix;
use crate::serialization::value::{Outcome, number};
use scene_logic::animation::{AnimationClock, HiddenPlayback};
use scene_logic::{button::pressed_transform, geometry::Affine};
use serde_json::{Value, json};

const IDLE: &str = "idle";
const PRESSED: &str = "on push";
const ON: &str = "on";
const OFF: &str = "off";
const NORMAL: &str = "normal";

pub(super) fn image_states(kind: &str) -> &'static [&'static str] {
    match kind {
        "button" => &[IDLE, PRESSED],
        "toggle button" => &[OFF, ON],
        "animation" => &[],
        _ => &[NORMAL],
    }
}

impl View {
    pub(super) fn sprite(&self, reference: &str, pressed: &Value) -> Outcome {
        let model = self.models.get(reference).ok_or("Unknown Scene model")?;
        let kind = model["kind"].as_str().unwrap_or_default();
        let key = match kind {
            "button" => {
                if pressed == reference && model["data"]["press_scale"].is_null() {
                    PRESSED
                } else {
                    IDLE
                }
            }
            "toggle button" => {
                if model["on"] == true {
                    ON
                } else {
                    OFF
                }
            }
            _ => NORMAL,
        };
        Ok(
            json!({"key":key,"interactive":model["enabled"]!=false && ["button","toggle button"].contains(&kind)}),
        )
    }

    pub(super) fn animation_time(&mut self, reference: &str, now: &Value) -> Outcome {
        let now = number(now).ok_or("Invalid animation clock")?;
        // A Scene's animations have historically continued while their assets are hidden.
        let clock = self
            .animation_clock
            .get_or_insert_with(|| AnimationClock::new(HiddenPlayback::Continue));
        clock
            .set_visible(reference, true, now)
            .map_err(|_| "Invalid animation clock")?;
        let time = clock
            .sample(reference, now)
            .map_err(|_| "Invalid animation clock")?
            .ok_or("Animation has no playback time")?;
        Ok(json!({"first":time.first,"seconds":time.seconds}))
    }

    pub(super) fn animation_foreground(&mut self, foreground: &Value, now: &Value) -> Outcome {
        let foreground = foreground
            .as_bool()
            .ok_or("Invalid animation foreground state")?;
        let now = number(now).ok_or("Invalid animation clock")?;
        self.animation_clock
            .get_or_insert_with(|| AnimationClock::new(HiddenPlayback::Continue))
            .set_foreground(foreground, now)
            .map_err(|_| "Invalid animation clock")?;
        Ok(Value::Null)
    }

    pub(super) fn sprite_node(&self, reference: &str, pressed: &Value, matrix: &Value) -> Outcome {
        let sprite = self.sprite(reference, pressed)?;
        let mut node = self.scroll_node(reference, &json!({"matrix": matrix}))?;
        if pressed == reference
            && let Some(scale) = self
                .models
                .get(reference)
                .filter(|model| model["kind"] == "button")
                .and_then(|model| number(&model["data"]["press_scale"]))
        {
            let mut draw = node["matrix"].clone();
            let idle =
                serde_json::from_value::<[f64; 6]>(draw.clone()).map_err(|_| "Invalid matrix")?;
            let draw_transform =
                pressed_transform(Affine(idle), scale).ok_or("Invalid press scale")?;
            let [a, b, c, d, _, _] = draw_transform.0;
            draw.as_array_mut().ok_or("Invalid matrix")?[..4].clone_from_slice(&[
                json!(a),
                json!(b),
                json!(c),
                json!(d),
            ]);
            node["drawMatrix"] = draw;
        }
        Ok(json!({"sprite": sprite, "node": node}))
    }

    pub(super) fn sprite_nodes(&self, entries: &Value, pressed: &Value) -> Outcome {
        entries
            .as_array()
            .ok_or("Invalid Scene sprite nodes")?
            .iter()
            .map(|entry| {
                let reference = entry[0].as_str().ok_or("Unknown Scene model")?;
                self.sprite_node(reference, pressed, &entry[1])
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array)
    }

    pub(super) fn scroll_nodes(&self, reference: &str, parent: &Value, nodes: &Value) -> Outcome {
        let parent = Affine(read_matrix(parent)?);
        nodes
            .as_array()
            .ok_or("Invalid Scene scroll nodes")?
            .iter()
            .map(|node| {
                let local = Affine(read_matrix(&node["matrix"])?);
                let mut node = node.clone();
                // Apply the Scene placement to each local part before the shared scroll offset.
                node["matrix"] = json!(parent.compose(local).0);
                self.scroll_node(reference, &node)
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array)
    }

    pub(super) fn scroll_node(&self, reference: &str, node: &Value) -> Outcome {
        let model = self.models.get(reference).ok_or("Unknown Scene model")?;
        let mut node = node.clone();
        if let Some(group) = model["group"].as_str() {
            let g = self.groups.get(group).ok_or("Invalid scroll group")?;
            let view = g.viewport;
            let offset = view
                .position([
                    number(&g.data["x"]).ok_or("Invalid scroll offset")?,
                    number(&g.data["y"]).ok_or("Invalid scroll offset")?,
                ])
                .ok_or("Invalid scroll offset")?;
            let mut translation = Affine::IDENTITY;
            translation.0[4] = number(&node["matrix"][4]).ok_or("Invalid matrix")?;
            translation.0[5] = number(&node["matrix"][5]).ok_or("Invalid matrix")?;
            let [_, _, _, _, x, y] = offset.move_content(translation).0;
            node["matrix"][4] = json!(x);
            node["matrix"][5] = json!(y);
            let [x, y] = view.rect.origin;
            let [width, height] = view.rect.size;
            node["clip"] = json!({"x":x,"y":y,"width":width,"height":height});
        }
        Ok(node)
    }
}
