#![forbid(unsafe_code)]

#[cfg(target_arch = "wasm32")]
#[path = "../src/platform/data/blob_hash.rs"]
mod blob_hash;

#[cfg(target_arch = "wasm32")]
// Both Worker entry points use the shared ZIP parser.
#[allow(dead_code, unused_imports)]
#[path = "../src/assets/zip_import.rs"]
mod zip;

#[cfg(target_arch = "wasm32")]
#[path = "../src/assets/zip_import/bindings.rs"]
mod user_zip;

#[cfg(target_arch = "wasm32")]
mod decoder {
    use super::zip;
    use serde_json::{Value, json};
    use wasm_bindgen::prelude::*;

    fn js_error(message: &str) -> JsValue {
        JsValue::from_str(message)
    }

    #[wasm_bindgen]
    pub fn package_layout() -> String {
        json!({
            "chunkSize": zip::CHUNK_SIZE,
            "centralHeader": zip::CENTRAL_HEADER_SIZE,
            "localHeader": zip::LOCAL_HEADER_SIZE,
            "endSize": 22,
        })
        .to_string()
    }

    #[wasm_bindgen]
    pub fn package_metadata(method: &str, bytes: &[u8], input: &str) -> Result<String, JsValue> {
        let args: Value =
            serde_json::from_str(input).map_err(|_| js_error("Invalid ZIP arguments"))?;
        let offset = |value: &Value| value.as_u64().ok_or(js_error("Invalid ZIP offset"));
        let result = match method {
            "end" => serde_json::to_value(
                zip::package_directory(bytes, offset(&args[0])?).map_err(js_error)?,
            ),
            "centralSize" => {
                serde_json::to_value(zip::central_record_size(bytes).map_err(js_error)?)
            }
            "central" => serde_json::to_value(zip::package_central_entry(bytes).map_err(js_error)?),
            "localSize" => serde_json::to_value(zip::local_record_size(bytes).map_err(js_error)?),
            "local" => {
                let entry = serde_json::from_value(args[0].clone())
                    .map_err(|_| js_error("Invalid ZIP entry"))?;
                serde_json::to_value(
                    zip::package_local_entry(&entry, bytes, offset(&args[1])?).map_err(js_error)?,
                )
            }
            _ => return Err(js_error("Unknown ZIP metadata request")),
        };
        result
            .map(|value| value.to_string())
            .map_err(|_| js_error("Invalid ZIP metadata"))
    }

    #[wasm_bindgen]
    pub struct PackageDecoder(zip::Inflate);

    #[wasm_bindgen]
    impl PackageDecoder {
        #[wasm_bindgen(constructor)]
        pub fn new(
            method: u16,
            compressed: u32,
            uncompressed: u32,
            crc: u32,
        ) -> Result<Self, JsValue> {
            zip::Inflate::new(method, compressed.into(), uncompressed.into(), crc)
                .map(Self)
                .map_err(js_error)
        }

        pub fn push(&mut self, input: &[u8]) -> Result<Vec<u8>, JsValue> {
            self.0.push(input).map_err(js_error)
        }

        pub fn consumed(&self) -> u32 {
            self.0.consumed() as u32
        }

        pub fn ended(&self) -> bool {
            self.0.ended()
        }
    }
}
