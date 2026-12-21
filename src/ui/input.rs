use scene_logic::{
    edit::Kind,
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
    state: SharedInput<String>,
}

impl Input {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        let pointer = a[0].as_i64().and_then(|id| i32::try_from(id).ok());
        match method {
            "pointer" => Ok(self
                .state
                .active_press()
                .map_or(Value::Null, Self::snapshot)),
            "available" => Ok(json!(
                self.state
                    .available(a[0] != false, if a[1] == 0 { 0 } else { -1 })
            )),
            "press" => self.press(pointer.ok_or("Invalid pointer ID")?, &a[1], a[2] == true),
            "matches" => Ok(json!(
                pointer.and_then(|id| self.state.owner_ref(id)).is_some()
            )),
            "referenceFor" => Ok(pointer
                .and_then(|id| self.state.owner_ref(id))
                .map_or(Value::Null, |press| json!(Self::reference(press)))),
            "move" => Ok(pointer
                .and_then(|id| {
                    self.state
                        .move_pointer(id, reported_context(&a[1]), a[2] == true)
                })
                .map_or(Value::Null, |press| Self::snapshot(&press))),
            "release" => {
                let context = reported_context(&a[2]);
                Ok(pointer.and_then(|id| self.state.release(id, context, a[1] != false, a[3] == true))
                    .map_or(Value::Null, |release| {
                        json!({"pointer":Self::snapshot(&release.press),"valid":release.activate})
                    }))
            }
            "cancel" => Ok(self
                .state
                .cancel()
                .map_or(Value::Null, |press| Self::snapshot(&press))),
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
            .map(|hit| {
                let (reference, enabled) =
                    if let Some(pair) = hit.as_array().filter(|pair| pair.len() == 2) {
                        (
                            &pair[0],
                            pair[1].as_bool().ok_or("Invalid pointer hit state")?,
                        )
                    } else {
                        (hit, true)
                    };
                let wire = reference.as_str().ok_or("Invalid pointer reference")?;
                if matches!(wire, "overlay_outside" | "home_leader") {
                    return Ok((
                        0,
                        Hit {
                            target: Target::Button(wire.to_owned()),
                            enabled,
                        },
                    ));
                }
                let (layer, reference) =
                    super::scene::layer_reference(wire).ok_or("Invalid pointer reference")?;
                let target = match reference.parts().0 {
                    Kind::Toggle => Target::Toggle(wire.to_owned()),
                    Kind::Button => Target::Button(wire.to_owned()),
                    Kind::Background if reference.as_str() == "background.main" => {
                        Target::Background(wire.to_owned())
                    }
                    _ => return Err("Invalid pointer reference"),
                };
                Ok((layer, Hit { target, enabled }))
            })
            .collect::<Result<Vec<_>, &str>>()?;
        let front = targets.iter().map(|(layer, _)| *layer).max().unwrap_or(0);
        let mut targets: Vec<_> = targets
            .into_iter()
            .filter_map(|(layer, hit)| (layer == front).then_some(hit))
            .collect();
        if targets
            .iter()
            .any(|hit| !matches!(hit.target, Target::Background(_)))
        {
            targets.retain(|hit| !matches!(hit.target, Target::Background(_)));
        }
        let press = self.state.press(
            CURRENT_CONTEXT,
            pointer,
            &targets,
            background.then(|| "start_game".to_owned()),
            if front == 0 {
                HitSelection::Unique
            } else {
                HitSelection::Frontmost
            },
        );
        Ok(json!(press.is_some()))
    }

    fn reference(press: &Press<String>) -> &str {
        match &press.target {
            Target::Button(reference)
            | Target::Toggle(reference)
            | Target::Background(reference) => reference,
        }
    }

    fn snapshot(press: &Press<String>) -> Value {
        json!({"id":press.pointer,"ref":Self::reference(press)})
    }
}
