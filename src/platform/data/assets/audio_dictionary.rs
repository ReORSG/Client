use crate::assets::browser_policy::{AudioDictionary, AudioReferenceKind};
use crate::serialization::value::response;
use serde_json::json;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct AudioDictionaryIndex(AudioDictionary);

#[wasm_bindgen]
impl AudioDictionaryIndex {
    #[wasm_bindgen(constructor)]
    pub fn new(text: &str, schema: Option<u32>) -> Result<AudioDictionaryIndex, JsError> {
        AudioDictionary::new_with_schema(text, schema)
            .map(Self)
            .map_err(JsError::new)
    }

    pub fn paths(&self) -> String {
        json!(self.0.paths()).to_string()
    }

    pub fn runtime_paths(&self) -> String {
        let paths = self.0.paths();
        let canonical =
            crate::assets::browser_policy::runtime_path_overrides(paths.iter().map(String::as_str));
        json!({"paths":paths,"canonicalOverrides":canonical}).to_string()
    }

    pub fn resolve(&self, reference: &JsValue, voice: bool) -> String {
        let kind = AudioReferenceKind::from_voice(voice);
        response(
            reference
                .as_string()
                .ok_or("Invalid AssetDictionary lookup argument")
                .and_then(|reference| self.0.resolve(&reference, kind))
                .map(|paths| json!(paths)),
        )
    }
}
