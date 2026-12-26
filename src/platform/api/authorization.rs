use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct AuthorizationCore {
    busy: bool,
}
#[wasm_bindgen]
impl AuthorizationCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn busy(&self) -> bool {
        self.busy
    }
    pub fn set_busy(&mut self, busy: bool) {
        self.busy = busy;
    }
    pub fn call(&self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "invalid_authentication_callback")
            .and_then(|a| crate::api::authorization::dispatch(method, &a));
        crate::api::session::result(result).to_string()
    }
}
#[wasm_bindgen]
pub fn authorization_base64url(bytes: &[u8]) -> String {
    crate::serialization::base64url::encode(bytes)
}
