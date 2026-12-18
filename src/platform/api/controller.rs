use crate::api::{controller::Controller, session::result};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct ServerControllerCore(Controller);

#[wasm_bindgen]
impl ServerControllerCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let Ok(a) = serde_json::from_str::<Value>(input) else {
            return result(Err("invalid_controller_arguments")).to_string();
        };
        let key = a[0].as_str().unwrap_or_default();
        let name = a[1].as_str().unwrap_or_default();
        let epoch = a[1].as_u64().unwrap_or_default();
        let response = match method {
            "cached" => self.0.cached(key),
            "operation" => self.0.operation(key),
            "history" => self.0.history(),
            "invalidate" => {
                self.0.invalidate();
                Value::Null
            }
            "beginRead" => result(
                self.0
                    .begin_read(key, name, a[2].clone(), &a[3])
                    .map(|e| json!(e)),
            ),
            "finishRead" => self.0.finish_read(key, epoch, a[2].clone(), a[3] == true),
            "endRead" => {
                self.0.end_read(key, epoch);
                Value::Null
            }
            "canChange" => result(self.0.can_change(key).map(|()| Value::Null)),
            "beginChange" => result(
                self.0
                    .begin_change(key, name, a[2].clone(), &a[3])
                    .map(|e| json!(e)),
            ),
            "finishChange" => self.0.finish_change(key, epoch, a[2].clone(), a[3] == true),
            "beginSync" => result(self.0.begin_sync(key, name, &a[2])),
            "finishSync" => self.0.finish_sync(key, epoch, a[2].clone()),
            _ => result(Err("unknown_controller_operation")),
        };
        response.to_string()
    }
}
