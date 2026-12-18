use crate::api::{session::result, subscription::Subscription};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct GuildBattleSubscriptionCore(Subscription);

#[wasm_bindgen]
impl GuildBattleSubscriptionCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn state(&self) -> String {
        self.0.state().to_string()
    }
    pub fn generation(&self) -> f64 {
        self.0.generation() as f64
    }
    pub fn stop(&mut self) {
        self.0.stop();
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let Ok(a) = serde_json::from_str::<Value>(input) else {
            return result(Err("invalid_subscription_arguments")).to_string();
        };
        let response = match method {
            "begin" => {
                self.0.begin(a[0].as_str().unwrap_or_default(), &a[1]);
                Ok(Value::Null)
            }
            "snapshot" => {
                self.0.snapshot(a[0].clone());
                Ok(Value::Null)
            }
            "update" => self.0.update(a[0].clone()).map(|()| Value::Null),
            "disconnected" => Ok(json!(self.0.disconnected(a[0].clone()))),
            "retry" => {
                self.0.retry();
                Ok(Value::Null)
            }
            _ => Err("unknown_subscription_operation"),
        };
        let mut response = result(response);
        if response["kind"] == "stream_battle_mismatch" {
            response["sent"] = json!(true);
        }
        response.to_string()
    }
}
