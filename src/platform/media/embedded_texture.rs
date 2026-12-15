use flate2::read::MultiGzDecoder;
use std::io::{self, Read};
use wasm_bindgen::prelude::*;

const GZIP_SIGNATURE: [u8; 2] = [0x1f, 0x8b];

pub(super) fn verify(bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.starts_with(&GZIP_SIGNATURE) {
        let mut decoder = MultiGzDecoder::new(bytes);
        let count =
            io::copy(&mut decoder, &mut io::sink()).map_err(|_| "Invalid gzip embedded texture")?;
        if count == 0 {
            return Err("Empty gzip embedded texture");
        }
    }
    Ok(())
}

#[wasm_bindgen]
pub fn inflate_embedded_texture(bytes: &js_sys::Uint8Array) -> Result<Option<Vec<u8>>, JsValue> {
    if bytes.length() < 2 || [bytes.get_index(0), bytes.get_index(1)] != GZIP_SIGNATURE {
        return Ok(None);
    }
    let compressed = bytes.to_vec();
    let mut decoder = MultiGzDecoder::new(compressed.as_slice());
    let mut output = Vec::new();
    let mut buffer = [0; 32 * 1024];
    loop {
        let count = decoder
            .read(&mut buffer)
            .map_err(|_| JsValue::from_str("Invalid gzip embedded texture"))?;
        if count == 0 {
            if output.is_empty() {
                return Err(JsValue::from_str("Empty gzip embedded texture"));
            }
            return Ok(Some(output));
        }
        output
            .try_reserve(count)
            .map_err(|_| JsValue::from_str("Embedded texture allocation failed"))?;
        output.extend_from_slice(&buffer[..count]);
    }
}
