use super::{playback_error, scoring::score, valid_samples};
use cridecoder::hca::{ClHca, HcaDecoder, HcaInfo};
use std::io::Cursor;
use wasm_bindgen::JsValue;

fn validate_decode(bytes: &[u8], key: u64, subkey: u16) -> Result<(), String> {
    let mut decoder =
        HcaDecoder::from_reader(Cursor::new(bytes)).map_err(|_| "Invalid HCA header")?;
    let blocks = decoder.info().block_count;
    let channels = decoder.info().channel_count as usize;
    decoder.set_encryption_key(key, subkey as u64);
    for _ in 0..blocks {
        let (pcm, count) = decoder
            .decode_frame()
            .map_err(|_| "HCA frame decode failed")?;
        // Interleaved sample count = decoded frame count * channel count.
        if !pcm.get(..count * channels).is_some_and(valid_samples) {
            return Err("Invalid HCA PCM".into());
        }
    }
    Ok(())
}
pub(super) fn find_key(
    bytes: &[u8],
    info: &HcaInfo,
    cached: &str,
    subkey: u16,
) -> Result<u64, JsValue> {
    let mut handle = Box::new(ClHca::new());
    handle
        .decode_header(&bytes[..info.header_size as usize])
        .map_err(|_| playback_error("header_invalid", "Invalid HCA header"))?;
    if let Ok(key) = cached.parse::<u64>()
        && key.to_string() == cached
        && score(&mut handle, bytes, info, key, subkey, &mut 0) > 0
        && validate_decode(bytes, key, subkey).is_ok()
    {
        return Ok(key);
    }
    let (mut start, mut best_score, mut best_key) = (0, 0, 0);
    for &key in crate::audio::hca_keys::KEYS {
        let value = score(&mut handle, bytes, info, key, subkey, &mut start);
        if value >= 0 && (best_score <= 0 || (value < best_score && value > 0)) {
            best_score = value;
            best_key = key;
        }
        if best_score == 1 {
            break;
        }
    }
    if best_score <= 0 {
        return Err(playback_error(
            "key_not_found",
            "HCA key verification failed",
        ));
    }
    validate_decode(bytes, best_key, subkey).map_err(|error| JsValue::from_str(&error))?;
    Ok(best_key)
}
