use serde_json::{Value, json};

const INITIAL_RETRY_MS: u32 = 1000;
const MAX_RETRY_MS: u32 = 30000;

pub struct Subscription {
    generation: u64,
    epoch: u64,
    delay: u32,
    state: Value,
}

impl Default for Subscription {
    fn default() -> Self {
        Self {
            generation: 0,
            epoch: 0,
            delay: INITIAL_RETRY_MS,
            state: Value::Null,
        }
    }
}

impl Subscription {
    pub fn state(&self) -> Value {
        self.state.clone()
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn stop(&mut self) {
        self.generation += 1;
        self.epoch = 0;
        self.delay = INITIAL_RETRY_MS;
        self.state = Value::Null;
    }
    pub fn begin(&mut self, id: &str, principal: &Value) {
        self.epoch += 1;
        self.state = json!({"phase":"resynchronizing","guild_battle_id":id,
            "principal_epoch":principal["principal_epoch"],"subscription_epoch":self.epoch,
            "snapshot":null,"update":null});
    }
    pub fn snapshot(&mut self, value: Value) {
        self.state["phase"] = json!("subscribing");
        self.state["snapshot"] = value;
    }
    pub fn update(&mut self, value: Value) -> Result<(), &'static str> {
        if value["guild_battle_id"] != self.state["guild_battle_id"] {
            return Err("stream_battle_mismatch");
        }
        self.state["phase"] = json!("subscribed");
        self.state["update"] = value;
        Ok(())
    }
    pub fn disconnected(&mut self, kind: Value) -> u32 {
        if self.state["phase"] == "subscribed" {
            self.delay = INITIAL_RETRY_MS;
        }
        self.state["phase"] = json!("disconnected");
        self.state["error"] = kind;
        self.state["retry_ms"] = json!(self.delay);
        self.delay
    }
    pub fn retry(&mut self) {
        // Exponential retry delay = min(previous delay * 2, 30 seconds).
        self.delay = (self.delay * 2).min(MAX_RETRY_MS);
    }
}
