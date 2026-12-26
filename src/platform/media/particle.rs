use scene_logic::{
    animation::particle::{GravityEmitter, ParticleError, owner_tint_bytes},
    atlas::ParticleTexture,
    geometry::Affine,
    plist::Value,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct ParticleAsset {
    texture: BitmapSource,
    emitter: Option<ParticleEmitter>,
    embedded_reference: Option<String>,
}

enum BitmapSource {
    Embedded(js_sys::Uint8Array),
    External(String),
}

impl ParticleAsset {
    pub(super) fn new(
        plist: &Value,
        texture: ParticleTexture<'_>,
        embedded_reference: Option<String>,
    ) -> Result<Self, JsValue> {
        let emitter = ParticleEmitter::read(plist)?;
        let texture = match texture {
            ParticleTexture::Embedded(bytes) => {
                BitmapSource::Embedded(js_sys::Uint8Array::from(bytes.as_ref()))
            }
            ParticleTexture::External(path) => BitmapSource::External(path),
        };
        Ok(Self {
            texture,
            emitter,
            embedded_reference,
        })
    }
}

#[wasm_bindgen]
impl ParticleAsset {
    pub fn embedded_reference(&self) -> Option<String> {
        self.embedded_reference.clone()
    }
    pub fn external_path(&self) -> Option<String> {
        match &self.texture {
            BitmapSource::External(path) => Some(path.clone()),
            BitmapSource::Embedded(_) => None,
        }
    }

    pub fn embedded_bytes(&self) -> Option<js_sys::Uint8Array> {
        match &self.texture {
            BitmapSource::Embedded(bytes) => Some(bytes.clone()),
            BitmapSource::External(_) => None,
        }
    }

    pub fn take_emitter(&mut self) -> Option<ParticleEmitter> {
        self.emitter.take()
    }
}

#[wasm_bindgen]
pub struct ParticleEmitter(GravityEmitter);

impl ParticleEmitter {
    pub(super) fn read(plist: &Value) -> Result<Option<Self>, JsValue> {
        match GravityEmitter::from_plist(plist) {
            Ok(emitter) => Ok(Some(Self(emitter))),
            Err(ParticleError::UnsupportedMode) => Ok(None),
            Err(error) => Err(JsValue::from_str(&format!(
                "Invalid particle emitter: {error:?}"
            ))),
        }
    }
}

#[wasm_bindgen]
impl ParticleEmitter {
    pub fn sample(&self, input: &str, width: u32, height: u32) -> Result<String, JsValue> {
        let ([frame, start], matrix, tint): ([f64; 2], [f64; 6], [f64; 4]) =
            serde_json::from_str(input).map_err(|error| JsValue::from_str(&error.to_string()))?;
        let tint = owner_tint_bytes(tint);
        let particles = self
            .0
            .sample(frame, start, [width, height], Affine(matrix))
            .map_err(|error| {
                JsValue::from_str(&format!("Cannot sample particle emitter: {error:?}"))
            })?;
        let parts = particles
            .into_iter()
            .map(|particle| {
                (
                    particle.matrix.0,
                    particle
                        .modulated_color(tint)
                        .map(|value| f64::from(value) / 255.0),
                    particle.blend,
                )
            })
            .collect::<Vec<_>>();
        serde_json::to_string(&parts).map_err(|error| JsValue::from_str(&error.to_string()))
    }
}
