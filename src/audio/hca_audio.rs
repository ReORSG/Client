//! Streaming PCM decoding. Key scoring follows the pinned vgmstream source, not the crate's 7-frame probe.
mod key_selection;
mod scoring;

use self::key_selection::find_key;
use cridecoder::hca::{HcaDecoder, HcaInfo};
use std::io::Cursor;
use wasm_bindgen::prelude::*;

fn playback_error(code: &str, detail: &str) -> JsValue {
    JsValue::from_str(&format!("{code}: {detail}"))
}

fn checked_info(bytes: &[u8]) -> Result<HcaInfo, &'static str> {
    let probe = HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|_| "Invalid HCA header")?;
    let info = probe.info();
    // Use the source rate for PCM timing; Web Audio converts it to the output device rate.
    if info.sampling_rate == 0 {
        return Err("HCA sample rate is zero");
    }
    if !(1..=2).contains(&info.channel_count) {
        return Err("HCA channel count is not one or two");
    }
    if info.block_count == 0 {
        return Err("HCA has no frames");
    }
    // The final frame ends at header size plus frame size times frame count.
    let end =
        u64::from(info.header_size) + u64::from(info.block_size) * u64::from(info.block_count);
    if end > bytes.len() as u64 {
        return Err("Truncated HCA");
    }
    Ok(info.clone())
}

#[wasm_bindgen]
pub fn validate_hca_import(bytes: &[u8]) -> Result<(), JsValue> {
    checked_info(bytes).map(|_| ()).map_err(JsValue::from_str)
}

fn valid_samples(samples: &[f32]) -> bool {
    samples.iter().all(|sample| sample.is_finite())
}

#[wasm_bindgen]
pub struct HcaStream {
    decoder: HcaDecoder<Cursor<Vec<u8>>>,
    blocks_left: u32,
    key: Option<u64>,
}
impl HcaStream {
    fn next_block(&mut self) -> Result<Option<Vec<f32>>, JsValue> {
        if self.finished() {
            Ok(None)
        } else {
            self.next_pcm().map(Some)
        }
    }
}

#[wasm_bindgen]
impl HcaStream {
    pub fn validate_next_pcm(&mut self) -> Result<(), JsValue> {
        crate::audio::pcm::probe(self.sample_rate(), || self.next_block())
    }

    pub fn pull_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        crate::audio::pcm::collect(self.sample_rate(), || self.next_block())
    }
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>, cached_key: &str, subkey: u16) -> Result<HcaStream, JsValue> {
        let info = checked_info(&bytes).map_err(|error| playback_error("header_invalid", error))?;
        let key = if info.encryption_enabled {
            Some(find_key(&bytes, &info, cached_key, subkey)?)
        } else {
            None
        };
        let mut decoder = HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|error| {
            if key.is_some() {
                playback_error(
                    "pcm_decode_failed",
                    &format!("HCA decoder initialization failed (復号/フレームDecodeの原因未分離): {error}"),
                )
            } else {
                playback_error("header_invalid", &format!("HCA initialization failed: {error}"))
            }
        })?;
        if let Some(key) = key {
            decoder.set_encryption_key(key, subkey as u64);
        }
        Ok(Self {
            decoder,
            blocks_left: info.block_count,
            key,
        })
    }
    pub fn verified_key(&self) -> String {
        self.key.map(|key| key.to_string()).unwrap_or_default()
    }
    pub fn channel_count(&self) -> u32 {
        self.decoder.info().channel_count
    }
    pub fn sample_rate(&self) -> u32 {
        self.decoder.info().sampling_rate
    }
    pub fn reset(&mut self) {
        self.decoder.reset();
        self.blocks_left = self.decoder.info().block_count;
    }
    pub fn finished(&self) -> bool {
        self.blocks_left == 0
    }
    pub fn next_pcm(&mut self) -> Result<Vec<f32>, JsValue> {
        if self.blocks_left == 0 {
            return Ok(Vec::new());
        }
        let channels = self.decoder.info().channel_count as usize;
        let (samples, count) = self.decoder.decode_frame().map_err(|error| {
            let context = if self.key.is_some() {
                "HCA frame decode failed (復号/フレームDecodeの原因未分離)"
            } else {
                "HCA frame decode failed"
            };
            playback_error("pcm_decode_failed", &format!("{context}: {error}"))
        })?;
        self.blocks_left -= 1;
        let mut stereo = Vec::with_capacity(count * 2);
        for sample in samples[..count * channels].chunks_exact(channels) {
            if !valid_samples(sample) {
                return Err(playback_error("pcm_decode_failed", "Invalid HCA PCM"));
            }
            stereo.extend_from_slice(&[sample[0], sample[channels - 1]]);
        }
        Ok(stereo)
    }
}
