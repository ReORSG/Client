use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn api_policy(method: &str, input: &str) -> String {
    match serde_json::from_str(input) {
        Ok(value) => crate::api::browser_policy::dispatch(method, &value),
        Err(_) => crate::api::session::result(Err("invalid_request")),
    }
    .to_string()
}

#[wasm_bindgen]
pub struct ApiResponseBody(crate::api::browser_policy::ResponseBody);
#[wasm_bindgen]
impl ApiResponseBody {
    #[wasm_bindgen(constructor)]
    pub fn new(max: f64) -> Result<Self, JsValue> {
        crate::api::browser_policy::ResponseBody::new(max)
            .map(Self)
            .map_err(JsValue::from_str)
    }
    pub fn append(&mut self, bytes: &[u8]) -> bool {
        self.0.append(bytes).is_ok()
    }
    pub fn take(&mut self) -> Vec<u8> {
        self.0.take()
    }
}
