use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn parse_audio_volumes(text: &str) -> String {
    crate::serialization::value::response(crate::audio::settings::parse_volumes(text))
}

#[wasm_bindgen]
pub fn audio_cache(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid audio cache arguments")
            .and_then(|args| crate::audio::key_cache::dispatch(method, &args)),
    )
}

#[wasm_bindgen]
pub struct AdxStream(crate::audio::adx::AdxDecoder);

impl AdxStream {
    fn next_block(&mut self) -> Result<Option<Vec<f32>>, JsValue> {
        if self.finished() {
            Ok(None)
        } else {
            self.next_pcm().map(Some)
        }
    }
}

#[wasm_bindgen]
impl AdxStream {
    pub fn validate_next_pcm(&mut self) -> Result<(), JsValue> {
        crate::audio::pcm::probe(self.sample_rate(), || self.next_block())
    }

    pub fn pull_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        crate::audio::pcm::collect(self.sample_rate(), || self.next_block())
    }
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Result<AdxStream, JsValue> {
        crate::audio::adx::AdxDecoder::new(bytes)
            .map(Self)
            .map_err(|error| error.into())
    }
    pub fn sample_rate(&self) -> u32 {
        self.0.sample_rate()
    }
    pub fn channel_count(&self) -> usize {
        self.0.channel_count()
    }
    pub fn verified_key(&self) -> String {
        String::new()
    }
    pub fn finished(&self) -> bool {
        self.0.finished()
    }
    pub fn reset(&mut self) {
        self.0.reset();
    }
    pub fn next_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        self.0.next_pcm().map_err(|error| error.into())
    }
}

#[wasm_bindgen]
pub fn validate_audio_pcm(pcm: &[f32], rate: f64) -> bool {
    crate::audio::pcm::validate(pcm, rate).is_ok()
}

#[wasm_bindgen]
pub struct StereoPcm([Vec<f32>; 2]);
#[wasm_bindgen]
impl StereoPcm {
    #[wasm_bindgen(constructor)]
    pub fn new(pcm: &[f32], rate: f64) -> Result<Self, JsValue> {
        crate::audio::pcm::channels(pcm, rate)
            .map(Self)
            .map_err(JsValue::from_str)
    }
    pub fn frames(&self) -> usize {
        self.0[0].len()
    }
    pub fn channel(&self, index: usize) -> Result<Vec<f32>, JsValue> {
        self.0
            .get(index)
            .cloned()
            .ok_or_else(|| JsValue::from_str("Invalid audio channel"))
    }

    pub fn copy_channel(
        &self,
        index: usize,
        destination: &js_sys::Float32Array,
    ) -> Result<(), JsValue> {
        let samples = self
            .0
            .get(index)
            .ok_or_else(|| JsValue::from_str("Invalid audio channel"))?;
        if destination.length() as usize != samples.len() {
            return Err(JsValue::from_str("Invalid audio channel length"));
        }
        destination.copy_from(samples);
        Ok(())
    }
}
#[wasm_bindgen]
pub struct AudioClock(crate::audio::pcm::Clock);
#[wasm_bindgen]
impl AudioClock {
    #[wasm_bindgen(constructor)]
    pub fn new(now: f64) -> Result<Self, JsValue> {
        crate::audio::pcm::Clock::new(now)
            .map(Self)
            .map_err(JsValue::from_str)
    }
    pub fn refill(&self, now: f64) -> bool {
        self.0.refill(now)
    }
    pub fn schedule(&mut self, now: f64, frames: u32, rate: f64) -> Result<f64, JsValue> {
        self.0
            .schedule(now, frames, rate)
            .map_err(JsValue::from_str)
    }
    pub fn started(&self) -> Option<f64> {
        self.0.started()
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct AudioMixerCore(crate::audio::playback::Mixer);
#[wasm_bindgen]
impl AudioMixerCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "Invalid audio playback arguments")
            .and_then(|a| self.0.call(method, &a));
        crate::serialization::value::response(result)
    }
}
