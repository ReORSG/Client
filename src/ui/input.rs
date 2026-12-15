use scene_logic::{
    edit::{AssetRef, Kind},
    input::{Context, Hit, HitSelection, Input as SharedInput, Press, Target},
};
use serde_json::{Value, json};

// The browser retains the Scene and layout identity and reports whether both are current.
const CURRENT_CONTEXT: Context = Context {
    scene_instance: 0,
    layout_revision: 0,
};
const EXPIRED_CONTEXT: Context = Context {
    scene_instance: 1,
    layout_revision: 0,
};

fn reported_context(current: &Value) -> Context {
    if current == true {
        CURRENT_CONTEXT
    } else {
        EXPIRED_CONTEXT
    }
}

#[derive(Default)]
pub struct Input {
    state: SharedInput<usize>,
    last_pointer: i32,
    reference: String,
}

impl Input {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        let pointer = a[0].as_i64().and_then(|id| i32::try_from(id).ok());
        match method {
            "pointer" => Ok(self
                .state
                .owner(self.last_pointer)
                .map_or(Value::Null, |press| self.snapshot(press))),
            "available" => Ok(json!(
                self.state
                    .available(a[0] != false, if a[1] == 0 { 0 } else { -1 })
            )),
            "press" => self.press(pointer.ok_or("Invalid pointer ID")?, &a[1], a[2] == true),
            "matches" => Ok(json!(pointer.and_then(|id| self.state.owner(id)).is_some())),
            "referenceFor" => Ok(pointer
                .and_then(|id| self.state.owner(id))
                .map_or(Value::Null, |_| json!(self.reference))),
            "move" => Ok(pointer
                .and_then(|id| {
                    self.state
                        .move_pointer(id, reported_context(&a[1]), a[2] == true)
                })
                .map_or(Value::Null, |press| self.snapshot(press))),
            "release" => {
                let context = reported_context(&a[2]);
                Ok(pointer.and_then(|id| self.state.release(id, context, a[1] != false, a[3] == true))
                    .map_or(Value::Null, |release| {
                        json!({"pointer":self.snapshot(release.press),"valid":release.activate})
                    }))
            }
            "cancel" => Ok(self
                .state
                .cancel()
                .map_or(Value::Null, |press| self.snapshot(press))),
            _ => Err("Unknown pointer operation"),
        }
    }

    fn press(
        &mut self,
        pointer: i32,
        hits: &Value,
        background: bool,
    ) -> Result<Value, &'static str> {
        let hits = hits.as_array().ok_or("Invalid pointer hits")?;
        let targets = hits
            .iter()
            .enumerate()
            .map(|(index, hit)| {
                let (reference, enabled) =
                    if let Some(pair) = hit.as_array().filter(|pair| pair.len() == 2) {
                        (
                            &pair[0],
                            pair[1].as_bool().ok_or("Invalid pointer hit state")?,
                        )
                    } else {
                        (hit, true)
                    };
                let reference = reference
                    .as_str()
                    .and_then(AssetRef::parse)
                    .ok_or("Invalid pointer reference")?;
                let target = match reference.parts().0 {
                    Kind::Toggle => Target::Toggle(index),
                    Kind::Button => Target::Button(index),
                    _ => return Err("Invalid pointer reference"),
                };
                Ok(Hit { target, enabled })
            })
            .collect::<Result<Vec<_>, &str>>()?;
        let press = self.state.press(
            CURRENT_CONTEXT,
            pointer,
            &targets,
            background.then_some(0),
            HitSelection::Unique,
        );
        let Some(press) = press else {
            return Ok(json!(false));
        };
        let reference = match press.target {
            Target::Background(_) => "start_game",
            Target::Button(index) | Target::Toggle(index) => {
                let hit = &hits[index];
                hit.as_str()
                    .or_else(|| hit[0].as_str())
                    .ok_or("Invalid pointer reference")?
            }
        };
        self.last_pointer = pointer;
        self.reference = reference.to_owned();
        Ok(json!(true))
    }

    fn snapshot(&self, press: Press<usize>) -> Value {
        json!({"id":press.pointer,"ref":self.reference})
    }
}
