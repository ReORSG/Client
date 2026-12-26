use super::View;
use crate::presentation::animation::read_matrix;
use crate::serialization::value::{Outcome, number};
use scene_logic::animation::{AnimationClock, HiddenPlayback};
use scene_logic::drawing::{Placement, Rect};
use scene_logic::edit::AssetRef;
use scene_logic::{button::ButtonVisual, geometry::Affine};
use serde_json::{Value, json};

const IDLE: &str = "idle";
const PRESSED: &str = "on push";
const ON: &str = "on";
const OFF: &str = "off";
const NORMAL: &str = "normal";

fn button_visual(model: &Value, pressed: bool) -> ButtonVisual {
    ButtonVisual::select(pressed, number(&model["data"]["press_scale"]))
}

impl View {
    pub(super) fn effect_reference(&self, reference: &str) -> Option<AssetRef> {
        self.effects
            .get(reference)
            .and_then(|effect| AssetRef::parse(effect))
    }

    pub(super) fn sprite(&self, reference: &str, pressed: &Value) -> Outcome {
        let model = self.models.get(reference).ok_or("Unknown Scene model")?;
        let kind = model["kind"].as_str().unwrap_or_default();
        let key = match kind {
            "button" => match button_visual(model, pressed == reference) {
                ButtonVisual::PressedImage => PRESSED,
                ButtonVisual::Idle | ButtonVisual::ScaledIdle(_) => IDLE,
            },
            "toggle button" => {
                if model["on"] == true {
                    ON
                } else {
                    OFF
                }
            }
            _ => NORMAL,
        };
        let button = ["button", "toggle button"].contains(&kind)
            || (kind == "background" && model["data"]["button"].is_object());
        Ok(json!({"key":key,"button":button,"interactive":model["enabled"]!=false && button}))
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
        let mut sample = json!({"first":time.first,"seconds":time.seconds});
        if time.first
            && let Some(effect) = self.effect_reference(reference)
        {
            sample["effect"] = json!(effect.as_str());
        }
        Ok(sample)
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
        let model = &self.models[reference];
        let visual = button_visual(model, pressed == reference);
        if model["kind"] == "button" && matches!(visual, ButtonVisual::ScaledIdle(_)) {
            let idle = Affine(read_matrix(&node["matrix"])?);
            let draw = visual.draw_transform(idle).ok_or("Invalid press scale")?;
            node["drawMatrix"] = json!(draw.0);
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

    pub(super) fn frame_nodes(&self, resources: &Value, pressed: &Value) -> Outcome {
        let resources = resources
            .as_object()
            .ok_or("Invalid Scene frame resources")?;
        if resources
            .keys()
            .any(|reference| !self.models.contains_key(reference))
        {
            return Err("Unknown Scene model");
        }
        let mut nodes = Vec::with_capacity(resources.len());
        for reference in &self.order {
            let Some(resource) = resources.get(reference) else {
                continue;
            };
            if let Some(parts) = resource.get("parts") {
                let mut entry = json!({"reference":reference,
                    "parts":self.scroll_nodes(reference, &resource["matrix"], parts)?});
                if let Some(sizes) = resource.get("labelSizes") {
                    let owner =
                        self.scroll_node(reference, &json!({"matrix":resource["matrix"]}))?;
                    entry["labels"] = self.label_nodes(reference, &owner, sizes)?;
                }
                nodes.push(entry);
                continue;
            }
            let display = self.sprite_node(reference, pressed, &resource["matrix"])?;
            let key = &display["sprite"]["key"];
            let available = resource["states"]
                .as_array()
                .ok_or("Invalid Scene sprite states")?;
            if !available.contains(key) {
                continue;
            }
            let kind = self.models[reference]["kind"].as_str();
            let mut entry = json!({"reference":reference,"key":key,"node":display["node"],
                "button":display["sprite"]["button"],
                "interactive":display["sprite"]["interactive"] == true && resource["ready"] == true,
                "hitKey":(kind == Some("button")).then_some(IDLE)});
            if let Some(sizes) = resource.get("labelSizes") {
                entry["labels"] = self.label_nodes(reference, &display["node"], sizes)?;
            }
            nodes.push(entry);
        }
        Ok(json!(nodes))
    }

    fn label_nodes(&self, reference: &str, owner: &Value, sizes: &Value) -> Outcome {
        let data = &self.models[reference]["data"];
        let labels = data["texts"].as_array().ok_or("Invalid Scene labels")?;
        let sizes = sizes
            .as_array()
            .filter(|sizes| sizes.len() == labels.len())
            .ok_or("Invalid Scene label rasters")?;
        let matrix = Affine(read_matrix(
            owner.get("drawMatrix").unwrap_or(&owner["matrix"]),
        )?);
        let flip = [data["flip_x"] == true, data["flip_y"] == true];
        sizes
            .iter()
            .zip(labels)
            .map(|(size, label)| {
                if size.is_null() {
                    return Ok(Value::Null);
                }
                let size: [u32; 2] = serde_json::from_value(size.clone())
                    .map_err(|_| "Invalid Scene label raster size")?;
                let offset = [
                    number(&label["offset_x"]).ok_or("Invalid Scene label offset")?,
                    number(&label["offset_y"]).ok_or("Invalid Scene label offset")?,
                ];
                let placement = scene_logic::text::TextPlacement::new(matrix, flip, offset, size);
                let mut node = json!({"matrix":placement.matrix.0});
                if let Some(clip) = owner.get("clip") {
                    node["clip"] = clip.clone();
                }
                Ok(node)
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
            let offset = [
                number(&g.data["x"]).ok_or("Invalid scroll offset")?,
                number(&g.data["y"]).ok_or("Invalid scroll offset")?,
            ];
            let matrix = Affine(read_matrix(&node["matrix"])?);
            let placement = g
                .viewport
                .place(
                    Placement {
                        draw: matrix,
                        input: matrix,
                        // The renderer supplies local bounds after the image has been prepared.
                        local_bounds: Rect {
                            origin: [0.0; 2],
                            size: [0.0; 2],
                        },
                        scroll_clip: None,
                        visible: true,
                        enabled: true,
                    },
                    offset,
                )
                .ok_or("Invalid scroll offset")?;
            let [_, _, _, _, x, y] = placement.input.0;
            node["matrix"][4] = json!(x);
            node["matrix"][5] = json!(y);
            let clip = placement.scroll_clip.ok_or("Invalid scroll clip")?;
            let [x, y] = clip.origin;
            let [width, height] = clip.size;
            node["clip"] = json!({"x":x,"y":y,"width":width,"height":height});
        }
        Ok(node)
    }
}
