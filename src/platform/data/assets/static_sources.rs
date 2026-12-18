use scene_logic::index::MAX_SCENE_ID;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct StaticSourcesCore(crate::assets::static_sources::StaticSources);
#[wasm_bindgen]
impl StaticSourcesCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn insert(&mut self, path: &str, bytes: &[u8]) -> String {
        self.0.insert(path, bytes).to_string()
    }
    pub fn finish(&self) -> String {
        let result = self.0.finish();
        if result["ok"] != true {
            return result.to_string();
        }
        // Browser-side validation previously normalized JSON numbers through Number.
        // Every 48-bit SceneID is exactly representable as f64.
        let validated = crate::ui::runtime::Runtime::parse_index(&result["value"], |value| {
            let number = value.as_f64()?;
            ((1.0..=MAX_SCENE_ID as f64).contains(&number) && number.fract() == 0.0)
                .then_some(number as u64)
        });
        match validated {
            Ok(_) => serde_json::json!({"ok":true}),
            Err(error) => serde_json::json!({
                "ok":false,"dataType":"scene","path":"assets/scene/scene_index.json","error":error
            }),
        }
        .to_string()
    }
    pub fn declare_missing_scene(&mut self, path: &str) {
        self.0.declare_missing_scene(path);
    }
}
