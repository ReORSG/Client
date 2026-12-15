use flate2::read::MultiGzDecoder;
use std::io::Read;
use wasm_bindgen::prelude::*;

const GZIP_SIGNATURE: [u8; 2] = [0x1f, 0x8b];

pub(super) fn verify(bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.starts_with(&GZIP_SIGNATURE) {
        read_gzip_texture(bytes, |_| Ok(()))?;
    }
    Ok(())
}

#[wasm_bindgen]
pub fn inflate_embedded_texture(bytes: &js_sys::Uint8Array) -> Result<Option<Vec<u8>>, JsValue> {
    if bytes.length() < 2 || [bytes.get_index(0), bytes.get_index(1)] != GZIP_SIGNATURE {
        return Ok(None);
    }
    let mut output = Vec::new();
    read_gzip_texture(&bytes.to_vec(), |chunk| {
        output
            .try_reserve(chunk.len())
            .map_err(|_| "Embedded texture allocation failed")?;
        output.extend_from_slice(chunk);
        Ok(())
    })
    .map_err(JsValue::from_str)?;
    Ok(Some(output))
}

fn read_gzip_texture(
    bytes: &[u8],
    mut consume: impl FnMut(&[u8]) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let mut decoder = MultiGzDecoder::new(bytes);
    let mut buffer = [0; 32 * 1024];
    let mut has_content = false;
    loop {
        let count = decoder
            .read(&mut buffer)
            .map_err(|_| "Invalid gzip embedded texture")?;
        if count == 0 {
            return if has_content {
                Ok(())
            } else {
                Err("Empty gzip embedded texture")
            };
        }
        has_content = true;
        consume(&buffer[..count])?;
    }
}
