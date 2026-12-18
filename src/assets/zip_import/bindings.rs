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
                "chunkSize": zip::CHUNK_SIZE,
            })),
            "end" => value(zip::archive_end(bytes, number(&args, 0)?)),
            "zip64" => value(zip::zip64_directory(
                bytes,
                number(&args, 0)?,
                number(&args, 1)?,
            )),
            _ => Err("Unknown ZIP metadata request".into()),
        }
    })();
    match result {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(error) => json!({"ok": false, "error": error}),
    }
    .to_string()
}

fn safe_size(value: f64) -> Result<u64, JsValue> {
    if !value.is_finite()
        || value.fract() != 0.0
        || !(0.0..=MAX_SAFE_INTEGER as f64).contains(&value)
    {
        return Err(JsValue::from_str("Invalid ZIP size"));
    }
    Ok(value as u64)
}

#[wasm_bindgen]
pub struct ZipInspection(zip::Inspection);

#[wasm_bindgen]
impl ZipInspection {
    #[wasm_bindgen(constructor)]
    pub fn new(offset: f64, size: f64, count: f64) -> Result<Self, JsValue> {
        zip::Inspection::new(safe_size(offset)?, safe_size(size)?, safe_size(count)?)
            .map(Self)
            .map_err(JsValue::from_str)
    }

    pub fn next_read(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.0.next_read().map_err(JsValue::from_str)?)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<f64, JsValue> {
        self.0.push(bytes).map_err(JsValue::from_str)?;
        Ok(self.0.completed() as f64)
    }

    pub fn finish(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.0.finish().map_err(JsValue::from_str)?)
            .map_err(|error| JsValue::from_str(&error.to_string()))
    }
}

#[wasm_bindgen]
pub struct ZipImportDecoder(zip::Inflate);

#[wasm_bindgen]
impl ZipImportDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(method: u16, compressed: f64, uncompressed: f64, crc: u32) -> Result<Self, JsValue> {
        zip::Inflate::new(
            method,
            safe_size(compressed)?,
            safe_size(uncompressed)?,
            crc,
        )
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
