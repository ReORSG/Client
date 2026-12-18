use crate::platform::response;
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn validate_skill_sources(text: &str) -> String {
    response((|| {
        let records: Vec<crate::assets::master_source::SkillSource> =
            crate::serialization::json::parse(text)?;
        crate::assets::master_source::validate_skills(&records)?;
        Ok(json!({"record_count": records.len()}))
    })())
}

#[wasm_bindgen]
pub fn validate_game_assets_manifest(text: &str) -> String {
    response(
        crate::assets::game_assets::manifest(text)
            .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string())),
    )
}

#[wasm_bindgen]
pub fn plan_managed_assets(text: &str, client_files: &str) -> String {
    response((|| {
        let manifest = crate::assets::game_assets::manifest(text)?;
        let client =
            serde_json::from_str(client_files).map_err(|_| "invalid_distribution_files")?;
        let plan = crate::assets::browser_policy::managed_download_plan(&client, &manifest.files)?;
        Ok(json!({"files": manifest.files, "plan": plan}))
    })())
}

#[wasm_bindgen]
pub fn validate_startup_dictionary_digests(manifest: &str, digests: &str) -> String {
    crate::serialization::value::response(
        crate::assets::browser_policy::startup_dictionary_digests(manifest, digests),
    )
}

#[wasm_bindgen]
pub fn validate_game_assets_sources(manifest: &str, files: &str) -> String {
    response((|| {
        let manifest = crate::assets::game_assets::manifest(manifest)?;
        // This envelope is generated from individually validated files, not one Scene JSON.
        let files = serde_json::from_str(files).map_err(|error| error.to_string())?;
        serde_json::to_value(crate::assets::game_assets::sources(&manifest, &files)?)
            .map_err(|error| error.to_string())
    })())
}

#[wasm_bindgen]
pub fn quest_checkpoint_wave(quest_json: &str, wave_index: u32) -> Result<Vec<u8>, JsValue> {
    crate::quest::checkpoint::raw_wave_bytes(quest_json, wave_index)
        .map(<[u8]>::to_vec)
        .map_err(|error| JsValue::from_str(&error))
}

#[wasm_bindgen]
pub fn quest_checkpoint_wave_digest(quest_json: &str, wave_index: u32) -> Result<String, JsValue> {
    crate::quest::checkpoint::raw_wave_bytes(quest_json, wave_index)
        .map(|bytes| format!("{:x}", Sha256::digest(bytes)))
        .map_err(|error| JsValue::from_str(&error))
}
