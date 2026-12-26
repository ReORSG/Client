use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct AssetImportIndex(crate::assets::browser_policy::DictionaryImportIndex);

#[wasm_bindgen]
impl AssetImportIndex {
    #[wasm_bindgen(constructor)]
    pub fn new(
        text: &str,
        extension: &str,
        schema: Option<u32>,
    ) -> Result<AssetImportIndex, JsValue> {
        crate::assets::browser_policy::DictionaryImportIndex::new_with_schema(
            text,
            extension,
            &serde_json::json!(schema),
        )
        .map(Self)
        .map_err(JsValue::from_str)
    }

    pub fn plan(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 4]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size, digest, group]| self.0.plan(&name, &size, &digest, &group)),
        )
    }
    pub fn preflight(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 2]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size]| self.0.preflight(&name, &size)),
        )
    }
    pub fn candidate_paths(&self, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str::<[serde_json::Value; 2]>(input)
                .map_err(|_| "Invalid asset import arguments")
                .and_then(|[name, size]| self.0.candidate_paths(&name, &size)),
        )
    }
}

#[wasm_bindgen]
pub struct SceneReferenceIndex(crate::assets::browser_policy::SceneReferenceIndex);

#[wasm_bindgen]
impl SceneReferenceIndex {
    pub fn path_entries(&self) -> String {
        self.0.path_entries().to_string()
    }

    pub fn name_content(&self, name: &str) -> String {
        let (count, hash) = self.0.name_content(name);
        serde_json::json!({"count":count,"hash":hash}).to_string()
    }

    #[wasm_bindgen(constructor)]
    pub fn new(
        text: &str,
        extension: &str,
        schema: Option<u32>,
    ) -> Result<SceneReferenceIndex, JsValue> {
        crate::assets::browser_policy::SceneReferenceIndex::new(text, extension, schema)
            .map(Self)
            .map_err(JsValue::from_str)
    }

    pub fn scene_paths(&self, reference: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str(reference)
                .map_err(|_| "invalid_scene_asset_reference")
                .and_then(|reference| self.0.paths(&reference)),
        )
    }

    pub fn scene_candidates(&self, reference: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str(reference)
                .map_err(|_| "invalid_scene_asset_reference")
                .and_then(|reference| self.0.selection(&reference))
                .map(|(paths, hash_required)| serde_json::json!({"paths":paths,"hashRequired":hash_required})),
        )
    }
}
