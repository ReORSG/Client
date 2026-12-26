use crate::api::session::{Session, result, uint64};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn public_method(method: &str) -> String {
    result(crate::api::method_policy::public_method(method)).to_string()
}

#[wasm_bindgen]
pub fn validate_decimal_id(input: &str, player: bool, nonzero: bool) -> String {
    let value = serde_json::from_str(input).unwrap_or(Value::Null);
    result(uint64(&value, player, nonzero).map(Value::String)).to_string()
}

#[wasm_bindgen]
pub struct SessionCore(Session);

#[wasm_bindgen]
impl SessionCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Session::default())
    }
    pub fn state(&self) -> String {
        self.0.state().to_string()
    }
    pub fn connected(&self) -> bool {
        self.0.connected()
    }
    pub fn begin_authentication(&mut self) {
        self.0.begin_authentication();
    }
    pub fn complete_authentication(&mut self, epoch: f64, response: &str) -> String {
        let response = serde_json::from_str(response).unwrap_or(Value::Null);
        result(
            self.0
                .complete_authentication(epoch, &response)
                .map(|()| json!(null)),
        )
        .to_string()
    }
    pub fn disconnect(&mut self) {
        self.0.disconnect();
    }
    pub fn finish_transition(&mut self) -> f64 {
        self.0.finish_transition()
    }
    pub fn capture(&self) -> String {
        result(self.0.capture()).to_string()
    }
    pub fn is_current(&self, snapshot: &str) -> bool {
        serde_json::from_str(snapshot).is_ok_and(|value| self.0.is_current(&value))
    }
}

impl Default for SessionCore {
    fn default() -> Self {
        Self::new()
    }
}
