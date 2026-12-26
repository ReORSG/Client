use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct HomeVoiceCore(crate::presentation::characters::voice::HomeVoice);

#[wasm_bindgen]
impl HomeVoiceCore {
    #[wasm_bindgen(constructor)]
    pub fn new(seed: u64) -> Self {
        Self(crate::presentation::characters::voice::HomeVoice::new(seed))
    }
    pub fn enter(&mut self, character_number: u32, guild_active: bool, ap_full: bool) -> String {
        self.0.enter(character_number, guild_active, ap_full)
    }
    pub fn tap(&mut self, character_number: u32) -> String {
        self.0.tap(character_number)
    }
}

#[wasm_bindgen]
pub fn structure_model_preimage(
    adapter: &str,
    labels: &js_sys::Array,
    bytes: &js_sys::Array,
) -> Result<Vec<u8>, JsValue> {
    let inputs: Vec<_> = structure_inputs(labels, bytes)?
        .into_iter()
        .map(|(label, bytes)| (label, bytes.to_vec()))
        .collect();
    crate::presentation::model_fingerprint::preimage(adapter, &inputs).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn structure_model_digest_input(
    adapter: &str,
    labels: &js_sys::Array,
    bytes: &js_sys::Array,
) -> Result<js_sys::Uint8Array, JsValue> {
    use crate::presentation::model_fingerprint::fingerprint_error;
    use scene_logic::fingerprint::{StructurePart, structure_size, write_structure_parts};

    let inputs = structure_inputs(labels, bytes)?;
    let size = structure_size(
        adapter,
        inputs
            .iter()
            .map(|(label, bytes)| (label.len(), bytes.length() as usize)),
    )
    .map_err(|error| JsValue::from_str(fingerprint_error(error)))?;
    let size = u32::try_from(size)
        .map_err(|_| JsValue::from_str("Structure fingerprint input is too large"))?;
    let framed = js_sys::Uint8Array::new_with_length(size);
    let mut offset = 0;
    write_structure_parts(
        adapter,
        inputs
            .iter()
            .map(|(label, bytes)| (label.as_str(), bytes.length() as usize, bytes)),
        |part| match part {
            StructurePart::Header(header) => {
                let end = offset + header.len() as u32;
                framed.subarray(offset, end).copy_from(header);
                offset = end;
            }
            StructurePart::Payload(bytes) => {
                framed.set(bytes, offset);
                offset += bytes.length();
            }
        },
    )
    .map_err(|error| JsValue::from_str(fingerprint_error(error)))?;
    Ok(framed)
}

fn structure_inputs(
    labels: &js_sys::Array,
    bytes: &js_sys::Array,
) -> Result<Vec<(String, js_sys::Uint8Array)>, JsValue> {
    if labels.length() != bytes.length() {
        return Err(JsValue::from_str(
            "Structure labels and inputs differ in count",
        ));
    }
    labels
        .iter()
        .zip(bytes.iter())
        .map(|(label, bytes)| {
            let label = label
                .as_string()
                .ok_or_else(|| JsValue::from_str("Invalid structure input label"))?;
            let bytes = bytes
                .dyn_into::<js_sys::Uint8Array>()
                .map_err(|_| JsValue::from_str("Invalid structure input bytes"))?;
            Ok((label, bytes))
        })
        .collect()
}

#[wasm_bindgen]
pub fn animation_assets(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid animation asset arguments")
            .and_then(|args| crate::presentation::animation_assets::dispatch(method, &args)),
    )
}

#[wasm_bindgen]
pub struct AnimationDependencyCore(
    Result<crate::assets::browser_policy::DependencyResolver, &'static str>,
);

#[wasm_bindgen]
impl AnimationDependencyCore {
    #[wasm_bindgen(constructor)]
    pub fn new(base: &str, paths: Vec<String>) -> Self {
        Self(crate::assets::browser_policy::DependencyResolver::new(
            base,
            paths.iter().map(String::as_str).collect(),
        ))
    }

    pub fn resolve(&self, reference: &str) -> String {
        crate::serialization::value::response(
            crate::assets::browser_policy::DependencyResolver::lookup(&self.0, reference),
        )
    }

    pub fn resolve_batch(&self, references: Vec<String>) -> String {
        use crate::assets::browser_policy::DependencyResolver;
        use serde_json::{Value, json};

        let outcomes = references
            .iter()
            .map(
                |reference| match DependencyResolver::lookup(&self.0, reference) {
                    Ok(value) => json!({"ok":true,"value":value}),
                    Err(error) => json!({"ok":false,"error":error}),
                },
            )
            .collect();
        Value::Array(outcomes).to_string()
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct AnimationSpriteCore(crate::presentation::animation_assets::AnimationSpriteIndex);

#[wasm_bindgen]
impl AnimationSpriteCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_atlas(&mut self, path: &str, frames: Vec<String>) {
        self.0.add_atlas(path, frames);
    }

    pub fn select(&self, name: &str, scope: Option<String>) -> String {
        crate::serialization::value::response(self.0.select(name, scope.as_deref()))
    }
}

#[wasm_bindgen]
pub struct QuestPresentationCore(crate::presentation::quest::QuestPresentation);

#[wasm_bindgen]
impl QuestPresentationCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(crate::presentation::quest::QuestPresentation::default())
    }
    pub fn camera(&self) -> String {
        self.0.camera().to_string()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "invalid presentation arguments")
            .and_then(|args| self.0.call(method, &args));
        crate::serialization::value::response(result)
    }
}
impl Default for QuestPresentationCore {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub fn quest_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid geometry arguments")
        .and_then(|args| crate::presentation::geometry::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn quest_field_geometry(input: &str, opacity_pairs: &[f64]) -> Result<js_sys::Array, JsValue> {
    let matrices = serde_json::from_str(input)
        .map_err(|_| "Invalid affine matrix batch")
        .and_then(|args| crate::presentation::animation::dispatch("multiplyBatch", &args))
        .map_err(js_sys::Error::new)?;
    let (pairs, remainder) = opacity_pairs.as_chunks::<2>();
    if !remainder.is_empty() || matrices.as_array().map(Vec::len) != Some(pairs.len()) {
        return Err(js_sys::Error::new("Invalid quest opacity batch").into());
    }
    let opacity = crate::presentation::quest::field_opacities(pairs);
    let result = js_sys::Array::new();
    result.push(&JsValue::from_str(&matrices.to_string()));
    result.push(&js_sys::Float64Array::from(opacity.as_slice()));
    Ok(result)
}

#[wasm_bindgen]
pub fn scene_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid geometry arguments")
        .and_then(|args| crate::presentation::scene_geometry::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn animation(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid animation arguments")
        .and_then(|args| crate::presentation::animation::dispatch(method, &args));
    crate::serialization::value::response(result)
}

type EvaluatePose = fn(&serde_json::Value, &serde_json::Value, f64) -> crate::presentation::Outcome;

#[wasm_bindgen]
pub struct AnimationPoseCore {
    model: serde_json::Value,
    action: serde_json::Value,
    pose: EvaluatePose,
}

#[wasm_bindgen]
impl AnimationPoseCore {
    #[wasm_bindgen(constructor)]
    pub fn new(method: &str, input: &str) -> Result<AnimationPoseCore, JsValue> {
        let pose: EvaluatePose = match method {
            "pose" => crate::presentation::animation::pose,
            "widgetPose" => crate::presentation::widget::pose,
            _ => return Err(JsValue::from_str("Unknown animation operation")),
        };
        let [model, action] = serde_json::from_str(input)
            .map_err(|_| JsValue::from_str("Invalid animation arguments"))?;
        Ok(Self {
            model,
            action,
            pose,
        })
    }

    pub fn evaluate(&self, elapsed: &str) -> String {
        let result = serde_json::from_str(elapsed)
            .map_err(|_| "Invalid animation arguments")
            .and_then(|[value]: [serde_json::Value; 1]| {
                let elapsed = crate::serialization::value::number(&value)
                    .ok_or("Invalid animation number")?;
                (self.pose)(&self.model, &self.action, elapsed)
            });
        crate::serialization::value::response(result)
    }
}

#[wasm_bindgen]
pub fn parse_export_json(bytes: &[u8], file: Option<String>) -> String {
    crate::serialization::value::response(
        crate::presentation::animation_source::parse_with_dependencies(bytes, file.as_deref()),
    )
}

#[wasm_bindgen]
pub fn render_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid render arguments")
        .and_then(|a| crate::presentation::render::dispatch(method, &a));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn render_draw_geometry_batch(input: &str) -> Result<JsValue, JsValue> {
    let args =
        serde_json::from_str(input).map_err(|_| js_sys::Error::new("Invalid render arguments"))?;
    let plans = crate::presentation::render::draw_plans(&args).map_err(js_sys::Error::new)?;
    let mut vertices = Vec::new();
    let metadata: Vec<_> =
        plans
            .into_iter()
            .map(|plan| {
                plan.map(|plan| {
                    let patches: Vec<_> =
                        plan.patches
                            .into_iter()
                            .map(|patch| {
                                // JSON represented non-finite vertices as null, which Float32Array converted to zero.
                                vertices.push(patch.vertices.map(|value| {
                                    if value.is_finite() { value as f32 } else { 0.0 }
                                }));
                                (patch.tiled, patch.uv, patch.atlas)
                            })
                            .collect();
                    (plan.scissor, plan.tint, plan.blend, patches)
                })
            })
            .collect();
    let result = js_sys::Array::new();
    result.push(&JsValue::from_str(&serde_json::json!(metadata).to_string()));
    result.push(js_sys::Float32Array::from(vertices.as_flattened()).as_ref());
    Ok(result.into())
}
