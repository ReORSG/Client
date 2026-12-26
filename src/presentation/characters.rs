use super::{Outcome, Point, character_motion::Motion, geometry, lerp, point};
use crate::serialization::value::{number, safe_integer};
use serde_json::{Value, json};
use std::collections::BTreeMap;

mod attack;
mod battle_feedback;
mod damage_schedule;
mod field;
pub(crate) use field::PreparedField;
pub(crate) mod voice;

const JUMP_SECONDS: f64 = 0.20;
const JUMP_HEIGHT: f64 = 120.0;
const RUN_SECONDS: f64 = 1.0;
const EXIT_SECONDS: f64 = 2.0;

#[derive(Clone, Copy, PartialEq, Eq)]
enum MovementKind {
    Jump,
    Run,
    Exit,
}

struct Movement {
    start: Point,
    elapsed: f64,
    delay: f64,
    kind: MovementKind,
}
struct Damage {
    order: u64,
    remaining: f64,
    options: u32,
    ready: bool,
    hit: Option<Value>,
}
#[derive(Clone)]
struct Attack {
    phase: &'static str,
    jumping: bool,
    second: &'static str,
    destination: Option<Point>,
    remaining: f64,
    missing_movement: bool,
    reaction_hit_pending: bool,
}

impl Attack {
    fn awaits_movement(&self) -> bool {
        matches!(
            self.phase,
            "attack_in" | "attack" | "attack2" | "attack_out" | "landing"
        )
    }
}
const RETIREMENT_SECONDS: f64 = 0.25;
const RETIREMENT_DRAW_STATE: u8 = 5;

struct Character {
    base: Point,
    home: Point,
    destination: Point,
    current: Point,
    center: Point,
    head: Point,
    center_y: f64,
    head_y: f64,
    scale: f64,
    request: f64,
    consumed: bool,
    movement: Option<Movement>,
    attack: Option<Attack>,
    damage: Vec<Damage>,
    status_release_order: [u64; 5],
    heal_order: u64,
    previous_voice: i64,
    display: Motion,
    revival: Option<super::revival::Revival>,
    retirement_remaining: Option<f64>,
}

#[derive(Default)]
pub struct Characters {
    values: BTreeMap<String, Character>,
    last_request: f64,
    next_damage: u64,
}

impl Characters {
    pub fn begin_retirement(&mut self, ids: &Value) -> Outcome {
        let ids = ids.as_array().ok_or("Invalid Quest retirement targets")?;
        if ids
            .iter()
            .any(|id| !self.values.contains_key(&id.to_string()))
        {
            return Err("Invalid Quest retirement target");
        }
        for id in ids {
            let actor = self
                .values
                .get_mut(&id.to_string())
                .ok_or("Invalid Quest retirement target")?;
            actor.movement = None;
            actor.retirement_remaining.get_or_insert(RETIREMENT_SECONDS);
        }
        Ok(Value::Null)
    }

    pub fn retirement_pending(&self) -> bool {
        self.values
            .values()
            .any(|actor| actor.retirement_remaining.is_some_and(|time| time > 0.0))
    }

    pub fn wave_end_readiness(&self) -> Value {
        let mut actors = self.values.values();
        let action_idle = actors.clone().all(|actor| {
            actor.movement.is_none()
                && actor
                    .attack
                    .as_ref()
                    .is_none_or(|attack| matches!(attack.phase, "complete" | "wait"))
        });
        let effects_idle = actors.clone().all(|actor| {
            actor.damage.is_empty()
                && actor
                    .revival
                    .as_ref()
                    .is_none_or(super::revival::Revival::settled)
        });
        let living_units_idle = actors.all(|actor| actor.display.settled());
        json!({
            "action_idle":action_idle,
            "effects_idle":effects_idle,
            "living_units_idle":living_units_idle,
        })
    }

    pub fn add(&mut self, id: &Value, base: &Value, options: &Value) -> Outcome {
        let error = "invalid character position";
        if self.values.contains_key(&id.to_string()) {
            return Err(error);
        }
        let base = point(base).ok_or(error)?;
        let home = options
            .get("home")
            .map(point)
            .unwrap_or(Some(base))
            .ok_or(error)?;
        let center_y = options
            .get("centerY")
            .map(number)
            .unwrap_or(Some(geometry::CENTER_Y))
            .ok_or(error)?;
        let head_y = options
            .get("headY")
            .map(number)
            .unwrap_or(Some(geometry::HEAD_Y))
            .ok_or(error)?;
        let scale = options
            .get("scale")
            .map(number)
            .unwrap_or(Some(geometry::CHARACTER_SCALE))
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let mid = options
            .get("mid")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!({"x":0.0,"y":center_y}));
        let top = options
            .get("top")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!({"x":0.0,"y":head_y}));
        let offsets = geometry::offsets(&json!({"scale":scale,"mid":mid,"top":top}))?;
        let center = point(&offsets["center"]).ok_or(error)?;
        let head = point(&offsets["head"]).ok_or(error)?;
        self.values.insert(
            id.to_string(),
            Character {
                base,
                home,
                destination: home,
                current: home,
                center,
                head,
                center_y,
                head_y,
                scale,
                request: 0.0,
                consumed: false,
                movement: None,
                attack: None,
                damage: Vec::new(),
                previous_voice: -1,
                display: Motion::default(),
                status_release_order: [0; 5],
                heal_order: 0,
                revival: None,
                retirement_remaining: None,
            },
        );
        Ok(Value::Null)
    }
    pub fn begin_request(&mut self, id: &Value, request: &Value) -> Outcome {
        self.replace_request(id, request, false)
    }
    fn replace_request(&mut self, id: &Value, request: &Value, preserve_damage: bool) -> Outcome {
        let error = "stale motion request";
        let request = safe_integer(request)
            .filter(|v| *v > self.last_request)
            .ok_or(error)?;
        let character = self.values.get_mut(&id.to_string()).ok_or(error)?;
        self.last_request = request;
        character.request = request;
        character.consumed = false;
        character.movement = None;
        character.attack = None;
        if !preserve_damage {
            character.damage.clear();
        }
        character.revival = None;
        character.display.cancel();
        Ok(Value::Null)
    }
    pub fn has(&self, id: &Value) -> bool {
        self.values.contains_key(&id.to_string())
    }
    pub fn jump(&mut self, id: &Value, request: &Value, destination: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale motion event")?;
        if Some(c.request) != number(request) || c.request == 0.0 || c.consumed {
            return Err("stale motion event");
        }
        let destination = point(destination).ok_or("jump destination required")?;
        start_jump(c, destination);
        Ok(Value::Null)
    }
    pub fn snapshot(&self, id: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        Ok(
            json!({"base":c.base,"home":c.home,"destination":c.destination,"current":c.current,
            "center":c.center,"head":c.head,"centerY":c.center_y,"headY":c.head_y,"scale":c.scale,
            "motion":c.attack.as_ref().map(|a|a.phase),"display":c.display.snapshot()}),
        )
    }
    pub fn visual_snapshot(&self, id: &Value) -> Outcome {
        let character = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        Ok(character.display.visual_snapshot())
    }
    pub fn motion_phase(&self, id: &Value) -> Outcome {
        let character = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        Ok(json!(character.attack.as_ref().map(|attack| attack.phase)))
    }
    pub fn run(&mut self, id: &Value, request: &Value, input: &Value) -> Outcome {
        let error = "Invalid run request";
        let exiting = input["exiting"].as_bool().ok_or(error)?;
        let delay = number(&input["delaySeconds"])
            .filter(|v| *v >= 0.0 && *v <= if exiting { 0.25 } else { 0.5 })
            .ok_or(error)?;
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != safe_integer(request) || c.consumed {
            return Err("Stale run request");
        }
        let destination = if exiting {
            Point {
                x: c.current.x - 1280.0,
                y: c.current.y + 720.0,
            }
        } else {
            point(&input["destination"]).ok_or(error)?
        };
        if !destination.x.is_finite() || !destination.y.is_finite() {
            return Err(error);
        }
        if !c.display.start_run(exiting)? {
            c.consumed = true;
            if !exiting {
                c.current = destination;
                c.destination = destination;
                c.movement = None;
                c.attack = None;
            }
            return Ok(json!({"started":false}));
        }
        c.attack = None;
        c.consumed = true;
        c.destination = destination;
        c.movement = Some(Movement {
            start: c.current,
            elapsed: 0.0,
            delay: if delay < 0.016 { 0.0 } else { delay },
            kind: if exiting {
                MovementKind::Exit
            } else {
                MovementKind::Run
            },
        });
        Ok(json!({"started":true,"se":if exiting { None } else { Some(57) }}))
    }
    pub fn hit(&self, id: &Value, pointer: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        geometry::body_hit(pointer, &json!(c.current), &json!(c.center))
    }
    pub fn motion_command(
        &mut self,
        id: &Value,
        request: &Value,
        operation: &str,
        input: &Value,
    ) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown character")?;
        if Some(c.request) != safe_integer(request) {
            return Err("Stale character motion request");
        }
        if operation == "reviveEvents" {
            return Ok(c.revival.as_mut().map_or_else(|| json!([]), |r| r.take()));
        }
        let revival = if operation == "revive" {
            Some(super::revival::Revival::new(
                input,
                c.display.revived_hp()?,
            )?)
        } else {
            None
        };
        let result = c.display.call(operation, input)?;
        if operation == "revive" {
            c.revival = revival;
            c.current = c.home;
            c.destination = c.home;
            c.movement = None;
            c.attack = None;
            c.damage.clear();
        } else if result["visible"] == false || (operation == "victory" && result["name"] == "win")
        {
            c.movement = None;
            c.attack = None;
        }
        Ok(result)
    }
    pub fn draw_order(&self, id: &Value, flags: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        geometry::draw_order(&json!(c.current), flags)
    }
    pub fn set_home(&mut self, id: &Value, home: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("invalid character home")?;
        c.home = point(home).ok_or("invalid character home")?;
        Ok(Value::Null)
    }
    fn next_request(&self) -> Outcome {
        self.check_request_capacity(1)?;
        Ok(json!(self.last_request + 1.0))
    }
    fn check_request_capacity(&self, count: usize) -> Result<(), &'static str> {
        const MAX_SAFE_REQUEST: f64 = 9_007_199_254_740_991.0;
        if count as f64 > MAX_SAFE_REQUEST - self.last_request {
            return Err("Motion request ID exhausted");
        }
        Ok(())
    }
    pub fn damage_request(&mut self, id: &Value) -> Outcome {
        let actor = self
            .values
            .get(&id.to_string())
            .ok_or("unknown damage target")?;
        if actor.request > 0.0 {
            return Ok(json!(actor.request));
        }
        let request = self.next_request()?;
        self.begin_request(id, &request)?;
        Ok(request)
    }
    pub fn cancel(&mut self, id: &Value, request: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale cancellation")?;
        if Some(c.request) != number(request) {
            return Err("stale cancellation");
        }
        c.attack = None;
        c.movement = None;
        c.damage.clear();
        c.request = 0.0;
        c.revival = None;
        c.consumed = true;
        c.display.cancel();
        Ok(Value::Null)
    }
    pub fn request_current(&self, id: &Value, request: &Value) -> bool {
        self.values
            .get(&id.to_string())
            .is_some_and(|c| c.request != 0.0 && Some(c.request) == safe_integer(request))
    }

    pub fn clear(&mut self) {
        self.values.clear();
    }
    pub fn advance(&mut self, seconds: f64) -> Result<(), &'static str> {
        for c in self.values.values_mut() {
            if let Some(remaining) = &mut c.retirement_remaining {
                *remaining = (*remaining - seconds).max(0.0);
            }
            if let Some(revival) = c.revival.as_mut() {
                revival.advance(seconds);
            }
            for delay in &mut c.damage {
                // Positive timers only subtract this update; eligibility starts on the next update.
                delay.ready = delay.remaining <= 0.0;
                if !delay.ready {
                    delay.remaining -= seconds;
                }
            }
            if let Some(a) = c.attack.as_mut().filter(|a| a.phase == "finish_wait") {
                a.remaining = (a.remaining - seconds).max(0.0);
                if a.remaining == 0.0 {
                    a.phase = "await_return";
                }
            }
            let Some(m) = c.movement.as_mut() else {
                continue;
            };
            let elapsed = (seconds - m.delay).max(0.0);
            m.delay = (m.delay - seconds).max(0.0);
            m.elapsed += elapsed;
            let duration = match m.kind {
                MovementKind::Jump => JUMP_SECONDS,
                MovementKind::Run => RUN_SECONDS,
                MovementKind::Exit => EXIT_SECONDS,
            };
            let p = (m.elapsed / duration).min(1.0);
            // Normal run P=S+(D-S)*u^(1/8); exit is linear. Jump adds 4*height*u*(1-u).
            let ratio = if m.kind == MovementKind::Run {
                p.powf(1.0 / 8.0)
            } else {
                p
            };
            let height = if m.kind == MovementKind::Jump {
                4.0 * JUMP_HEIGHT * p * (1.0 - p)
            } else {
                0.0
            };
            c.current = Point {
                x: lerp(m.start.x, c.destination.x, ratio),
                y: lerp(m.start.y, c.destination.y, ratio) + height,
            };
            if p == 1.0 {
                let kind = m.kind;
                c.movement = None;
                if kind == MovementKind::Run {
                    c.display.finish_run()?;
                }
                if let Some(a) = c.attack.as_mut() {
                    a.phase = match a.phase {
                        "outbound" => "await_attack",
                        "homebound" => "landing",
                        other => other,
                    };
                }
            }
        }
        Ok(())
    }
}

fn start_jump(character: &mut Character, destination: Point) {
    character.consumed = true;
    character.destination = destination;
    character.movement = Some(Movement {
        start: character.current,
        elapsed: 0.0,
        delay: 0.0,
        kind: MovementKind::Jump,
    });
}
