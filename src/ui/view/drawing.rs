use super::View;
use crate::serialization::value::{Outcome, number};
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
        let first = !self.started.contains_key(reference);
        let start = *self.started.entry(reference.to_owned()).or_insert(now);
        // Animation elapsed seconds = (browser timestamp - first visible timestamp) / 1000.
        Ok(json!({"first":first,"seconds":(now-start)/1000.0}))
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

    pub(super) fn scroll_nodes(&self, reference: &str, nodes: &Value) -> Outcome {
        nodes
            .as_array()
            .ok_or("Invalid Scene scroll nodes")?
            .iter()
            .map(|node| self.scroll_node(reference, node))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array)
    }

    pub(super) fn scroll_node(&self, reference: &str, node: &Value) -> Outcome {
        let model = self.models.get(reference).ok_or("Unknown Scene model")?;
        let mut node = node.clone();
        if let Some(group) = model["group"].as_str() {
            let g = self.groups.get(group).ok_or("Invalid scroll group")?;
            // Positive scroll X subtracts from scene X; positive scroll Y adds to scene Y.
            node["matrix"][4] = json!(
                number(&node["matrix"][4]).ok_or("Invalid matrix")?
                    - number(&g["x"]).ok_or("Invalid scroll offset")?
            );
            node["matrix"][5] = json!(
                number(&node["matrix"][5]).ok_or("Invalid matrix")?
                    + number(&g["y"]).ok_or("Invalid scroll offset")?
            );
            let width = number(&g["width"]).ok_or("Invalid scroll bounds")?;
            let height = number(&g["height"]).ok_or("Invalid scroll bounds")?;
            node["clip"] = json!({"x":number(&g["px"]).ok_or("Invalid scroll bounds")?-width/2.0,"y":number(&g["py"]).ok_or("Invalid scroll bounds")?-height/2.0,"width":width,"height":height});
        }
        Ok(node)
    }
}
