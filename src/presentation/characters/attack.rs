use super::{Attack, Character, Characters, start_jump};
use crate::presentation::{Outcome, geometry, point};
use crate::serialization::value::{integer, number, safe_integer};
use serde_json::{Value, json};

const FINISH_SECONDS: f64 = 0.25;

impl Characters {
    pub fn begin_attack(&mut self, id: &Value, request: &Value, options: &Value) -> Outcome {
        self.begin_attack_motion(id, request, options, None)
    }
    fn begin_attack_motion(
        &mut self,
        id: &Value,
        request: &Value,
        options: &Value,
        reaction: Option<&str>,
    ) -> Outcome {
        let error = "attack display inputs required";
        if !options.is_object() {
            return Err(error);
        }
        if self
            .values
            .get(&id.to_string())
            .and_then(|c| c.attack.as_ref())
            .is_some_and(|a| !matches!(a.phase, "wait" | "complete"))
        {
            return Err("attack display busy");
        }
        let boss = integer(&options["bossType"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let kind = integer(&options["type"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let tray = integer(&options["trayType"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let targetless = options["targetless"].as_bool().ok_or(error)?;
        let special = if targetless {
            false
        } else {
            options["special"].as_bool().ok_or(error)?
        };
        let jumping = reaction != Some("counter") && boss < 2.0 && kind != 4.0;
        let destination = if jumping {
            let mut jump_options = options.clone();
            if reaction == Some("pursuit") {
                jump_options["followUp"] = json!(true);
            }
            Some(point(&geometry::attack_destination(&jump_options)?).ok_or(error)?)
        } else {
            None
        };
        // A reaction can start while a confirmed hit on its attacker is pending.
        self.replace_request(id, request, reaction.is_some())?;
        let second = if reaction.is_some() {
            false
        } else if targetless {
            boss > 1.0 && tray > 4.0
        } else {
            special
        };
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale motion request")?;
        c.attack = Some(Attack {
            phase: "attack_in",
            jumping,
            second: if second { "attack2" } else { "attack" },
            destination,
            remaining: 0.0,
            missing_movement: false,
            reaction_hit_pending: reaction.is_some(),
        });
        c.display.lock_attack();
        Ok(Value::Null)
    }
    pub fn start_normal_attack(&mut self, id: &Value, options: &Value) -> Outcome {
        let request = self.next_request()?;
        self.begin_attack(id, &request, options)?;
        Ok(request)
    }
    pub fn start_reaction_attack(&mut self, id: &Value, options: &Value, kind: &Value) -> Outcome {
        let kind = kind
            .as_str()
            .filter(|kind| matches!(*kind, "counter" | "pursuit"))
            .ok_or("Invalid normal reaction kind")?;
        let request = self.next_request()?;
        self.begin_attack_motion(id, &request, options, Some(kind))?;
        Ok(request)
    }

    pub fn movement_event(
        &mut self,
        id: &Value,
        request: &Value,
        motion: &Value,
        event: &Value,
    ) -> Outcome {
        let error = "stale movement event";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        let attack = c.attack.as_ref().ok_or(error)?;
        if Some(c.request) != number(request)
            || motion.as_str() != Some(attack.phase)
            || !attack.awaits_movement()
        {
            return Err(error);
        }
        let event = integer(event)
            .filter(|v| [0.0, 1.0, 2.0].contains(v))
            .ok_or("invalid MovementEvent")?;
        if event == 0.0 {
            return Ok(json!({"completed":false}));
        }
        Ok(json!({"completed": Self::finish_attack_movement(c)?}))
    }

    pub fn missing_attack_movement(
        &mut self,
        id: &Value,
        request: &Value,
        motion: &Value,
    ) -> Outcome {
        let error = "stale missing movement notification";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        let attack = c.attack.as_mut().ok_or(error)?;
        if Some(c.request) != safe_integer(request)
            || motion.as_str() != Some(attack.phase)
            || !attack.awaits_movement()
        {
            return Err(error);
        }
        attack.missing_movement = true;
        Ok(Value::Null)
    }

    pub fn movement_current(
        &self,
        id: &Value,
        request: &Value,
        name: &Value,
        serial: &Value,
    ) -> bool {
        let Some(c) = self.values.get(&id.to_string()) else {
            return false;
        };
        if c.request == 0.0 || Some(c.request) != safe_integer(request) {
            return false;
        }
        if serial.is_null() {
            c.attack
                .as_ref()
                .is_some_and(|attack| attack.awaits_movement() && name == attack.phase)
        } else {
            let current = c.display.snapshot();
            current["name"] == *name && current["serial"] == *serial
        }
    }

    fn finish_attack_movement(c: &mut Character) -> Result<bool, &'static str> {
        let mut attack = c.attack.clone().ok_or("missing attack movement")?;
        attack.missing_movement = false;
        match attack.phase {
            "attack_in" | "attack_out" => {
                let outbound = attack.phase == "attack_in";
                if attack.jumping {
                    start_jump(
                        c,
                        if outbound {
                            attack.destination.ok_or("jump destination required")?
                        } else {
                            c.home
                        },
                    );
                    attack.phase = if outbound { "outbound" } else { "homebound" };
                } else {
                    attack.phase = if outbound { attack.second } else { "complete" };
                }
            }
            "landing" => attack.phase = "wait",
            _ if attack.jumping => {
                c.movement = None;
                attack.remaining = FINISH_SECONDS;
                attack.phase = "finish_wait";
            }
            _ => attack.phase = "attack_out",
        }
        let completed = matches!(attack.phase, "complete" | "wait");
        if completed {
            c.display.cancel();
        }
        c.attack = Some(attack);
        Ok(completed)
    }
    pub fn continue_attack(&mut self, id: &Value, request: &Value) -> Outcome {
        let error = "stale attack progression";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) {
            return Err(error);
        }
        let a = c.attack.as_mut().ok_or(error)?;
        a.phase = match a.phase {
            "await_attack" => a.second,
            "await_return" => "attack_out",
            _ => return Err("attack queue progression not ready"),
        };
        Ok(Value::Null)
    }

    pub fn finish_missing_movements(&mut self) -> Result<(), &'static str> {
        for c in self.values.values_mut() {
            if c.display.finish_missing_movement()? {
                c.movement = None;
                c.attack = None;
            }
            if c.attack
                .as_ref()
                .is_some_and(|attack| attack.missing_movement)
            {
                Self::finish_attack_movement(c)?;
            }
        }
        Ok(())
    }
}
