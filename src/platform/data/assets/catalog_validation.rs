use super::GameAssetsCore;
use crate::assets::{catalog::CatalogInputs, game_assets, master_diagnostics};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn validate(&mut self, manifest: &str, files: &str) -> String {
        self.validate_catalog_inputs(CatalogInputs::parse(manifest, files))
    }
    pub fn validate_file_entries(
        &mut self,
        manifest: &str,
        paths: Vec<String>,
        files: Vec<JsValue>,
    ) -> String {
        let inputs = (|| {
            let manifest = game_assets::manifest(manifest)?;
            if paths.len() != files.len() {
                return Err("Invalid catalog file entries".into());
            }
            let files = paths
                .into_iter()
                .zip(files)
                .map(|(path, value)| {
                    let text = if value.is_null() {
                        None
                    } else {
                        Some(value.as_string().ok_or("Invalid catalog file text")?)
                    };
                    Ok((path, text))
                })
                .collect::<Result<_, &str>>()?;
            Ok(CatalogInputs::from_files(manifest, files))
        })();
        self.validate_catalog_inputs(inputs)
    }
    fn validate_catalog_inputs(&mut self, inputs: Result<CatalogInputs, String>) -> String {
        let validated = inputs.and_then(|inputs| {
            let (diagnostics, invalid_csv) =
                master_diagnostics::inspect(&inputs.manifest, &inputs.files);
            if let Some(first) = diagnostics.first() {
                return Ok(serde_json::json!({
                    "ok": false, "error": "マスターデータに重複IDがあります。",
                    "kind": "corrupt", "dataType": "game_assets", "diagnostic": "duplicate_id",
                    "path": first.path, "masterDiagnostics": diagnostics, "invalidCsv": invalid_csv
                }));
            }
            if let Some(first) = invalid_csv.first() {
                return Ok(serde_json::json!({
                    "ok": false, "kind": "corrupt", "dataType": "game_assets",
                    "diagnostic": "invalid_csv", "path": first.path, "invalidCsv": invalid_csv
                }));
            }
            self.0.validate_inputs(&inputs)
        });
        match validated {
            Ok(value)=>value,
            Err(error)=>serde_json::json!({"ok":false,"error":"ゲームデータが破損しています。データを再ダウンロードしてください。","kind":"corrupt","dataType":"game_assets","path":"game_assets_manifest.json","diagnostic":error}),
        }.to_string()
    }
}
