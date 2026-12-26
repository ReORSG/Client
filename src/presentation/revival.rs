use serde::Deserialize;
use serde_json::{Value, json};

const DISPLAY_DELAY: f64 = 0.25;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    side: String,
    has_face: bool,
}

pub struct Revival {
    elapsed: Option<f64>,
    hp: f32,
    events: Vec<Value>,
}
impl Revival {
    pub(super) fn settled(&self) -> bool {
        self.elapsed.is_none() && self.events.is_empty()
    }

    pub fn new(input: &Value, hp: f32) -> Result<Self, &'static str> {
        let input: Input =
            serde_json::from_value(input.clone()).map_err(|_| "Invalid revival display input")?;
        if !matches!(input.side.as_str(), "LEFT" | "RIGHT") {
            return Err("Invalid revival display side");
        }
        let mut events = Vec::new();
        if input.side == "RIGHT" && input.has_face {
            events.push(json!({"kind":"faceHeal","effect":true}));
        }
        Ok(Self {
            elapsed: Some(0.0),
            hp,
            events,
        })
    }
    pub fn advance(&mut self, seconds: f64) {
        let Some(elapsed) = self.elapsed else {
            return;
        };
        // Elapsed display time = sum of foreground presentation seconds; emit once at 0.25 s.
        let elapsed = elapsed + seconds;
        self.elapsed = (elapsed < DISPLAY_DELAY).then_some(elapsed);
        if elapsed >= DISPLAY_DELAY {
            // Recovery text = trunc(Battle-confirmed HP); never recompute resurrection HP here.
            self.events.push(json!({"kind":"hpUpdate","hp":self.hp}));
            self.events
                .push(json!({"kind":"recoveryNumber","value":self.hp.trunc()}));
        }
    }
    pub fn take(&mut self) -> Value {
        json!(std::mem::take(&mut self.events))
    }
}
