use super::zip;
use serde::Serialize;
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;
use zip::MAX_SAFE_INTEGER;

fn value<T: Serialize>(input: zip::Result<T>) -> Result<Value, String> {
    serde_json::to_value(input?).map_err(|error| error.to_string())
}

fn number(args: &Value, index: usize) -> Result<u64, String> {
    args[index]
        .as_u64()
        .ok_or_else(|| "Invalid ZIP offset".into())
}

#[wasm_bindgen]
pub fn zip_import_metadata(method: &str, bytes: &[u8], input: &str) -> String {
    let result = (|| {
        let args: Value = serde_json::from_str(input).map_err(|error| error.to_string())?;
        match method {
            "layout" => Ok(json!({
                "endWindow": zip::END_WINDOW,
                "zip64End": zip::ZIP64_END_SIZE,
                "centralHeader": zip::CENTRAL_HEADER_SIZE,
                "localHeader": zip::LOCAL_HEADER_SIZE,
                "descriptorMax": 24,
                "chunkSize": zip::CHUNK_SIZE,
            })),
            "end" => value(zip::archive_end(bytes, number(&args, 0)?)),
            "zip64" => value(zip::zip64_directory(
                bytes,
                number(&args, 0)?,
                number(&args, 1)?,
            )),
            "centralSize" => value(zip::central_record_size(bytes)),
            "central" => value(zip::central_entry(bytes)),
            "localSize" => value(zip::local_record_size(bytes)),
            "local" => {
                let entry = serde_json::from_value(args[0].clone()).map_err(|e| e.to_string())?;
                value(zip::validate_local(&entry, bytes, number(&args, 1)?))
            }
            "descriptor" => {
                let entry = serde_json::from_value(args[0].clone()).map_err(|e| e.to_string())?;
                value(zip::descriptor_size(
                    &entry,
                    bytes,
                    args[1].as_bool().ok_or("Invalid descriptor width")?,
                ))
            }
            "order" => {
                let entries: Vec<_> =
                    serde_json::from_value(args[0].clone()).map_err(|e| e.to_string())?;
                value(zip::checked_order(&entries, number(&args, 1)?))
            }
            _ => Err("Unknown ZIP metadata request".into()),
        }
    })();
    match result {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(error) => json!({"ok": false, "error": error}),
    }
    .to_string()
}

#[wasm_bindgen]
pub struct ZipImportDecoder(zip::Inflate);

#[wasm_bindgen]
impl ZipImportDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(method: u16, compressed: f64, uncompressed: f64, crc: u32) -> Result<Self, JsValue> {
        let size = |value: f64| {
            if !value.is_finite()
                || value.fract() != 0.0
                || !(0.0..=MAX_SAFE_INTEGER as f64).contains(&value)
            {
                return Err(JsValue::from_str("Invalid ZIP size"));
            }
            Ok(value as u64)
        };
        zip::Inflate::new(method, size(compressed)?, size(uncompressed)?, crc)
            .map(Self)
            .map_err(JsValue::from_str)
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0.push(bytes).map_err(JsValue::from_str)
    }
    pub fn consumed(&self) -> f64 {
        self.0.consumed() as f64
    }
    pub fn ended(&self) -> bool {
        self.0.ended()
    }
}
