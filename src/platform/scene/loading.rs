use scene_logic::loading::FileReadOrder;
use wasm_bindgen::prelude::*;

#[derive(serde::Deserialize)]
struct DeclaredFile {
    path: String,
    required: bool,
}

#[wasm_bindgen]
pub struct SceneFileReadOrderCore {
    order: FileReadOrder,
}

#[wasm_bindgen]
impl SceneFileReadOrderCore {
    #[wasm_bindgen(constructor)]
    pub fn new(input: &str) -> Result<SceneFileReadOrderCore, JsValue> {
        let (files, bindings): (Vec<DeclaredFile>, Vec<String>) = serde_json::from_str(input)
            .map_err(|_| js_sys::Error::new("Invalid Scene file read plan"))?;
        Ok(Self {
            order: FileReadOrder::new(
                files.iter().map(|file| (file.path.as_str(), file.required)),
                bindings.iter().map(String::as_str),
            ),
        })
    }

    pub fn ready_indices(&self, input: &str) -> Result<Vec<u32>, JsValue> {
        let requests: Vec<(String, Option<String>)> = serde_json::from_str(input)
            .map_err(|_| js_sys::Error::new("Invalid Scene file read requests"))?;
        let requests: Vec<_> = requests
            .iter()
            .map(|(path, binding)| (path.as_str(), binding.as_deref()))
            .collect();
        self.order
            .ready_indices(&requests)
            .into_iter()
            .map(|index| {
                u32::try_from(index)
                    .map_err(|_| js_sys::Error::new("Too many Scene file read requests").into())
            })
            .collect()
    }
}
