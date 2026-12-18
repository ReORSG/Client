use super::{Outcome, lerp};
use crate::serialization::value::{integer, safe_integer};
use serde::Serialize;
use serde_json::{Value, json};

const CAMERA_SECONDS: f64 = 0.20;
const SHAKE_STEP_SECONDS: f64 = 0.03;
const SHAKE_CYCLES: i32 = 4;
const SHAKE_DECAY: f64 = 0.75;
const DAMAGE_AMPLITUDE: f64 = 36.0;
const SHAKE_DIRECTIONS: [(f64, f64); 4] = [(-1.0, -1.0), (1.0, 1.0), (1.0, -1.0), (-1.0, 1.0)];

#[derive(Clone, Copy, Serialize)]
pub struct Transform {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
}
const NORMAL: Transform = Transform {
    x: 0.0,
    y: 0.0,
    scale: 1.0,
};
const LEFT: Transform = Transform {
    x: 300.0,
    y: -50.0,
    scale: 1.5,
};
const RIGHT: Transform = Transform {
    x: -100.0,
    y: 50.0,
    scale: 1.25,
};

struct Action {
    elapsed: f64,
    start: Transform,
    targets: Vec<Transform>,
    duration: f64,
}
impl Action {
    fn advance(&mut self, seconds: f64) -> (Transform, bool) {
        self.elapsed += seconds;
        let index = ((self.elapsed / self.duration).floor() as usize).min(self.targets.len() - 1);
        // Segment progress = min((elapsed - segment index * duration) / duration, 1).
        let p = ((self.elapsed - index as f64 * self.duration) / self.duration).min(1.0);
        let start = if index == 0 {
            self.start
        } else {
            self.targets[index - 1]
        };
        let end = self.targets[index];
        (
            Transform {
                x: lerp(start.x, end.x, p),
                y: lerp(start.y, end.y, p),
                scale: lerp(start.scale, end.scale, p),
            },
            self.elapsed >= self.duration * self.targets.len() as f64,
        )
    }
}

pub struct Camera {
    pub transform: Transform,
    target: Transform,
    action: Option<Action>,
    shake: Option<Action>,
    zoomed: bool,
}
impl Default for Camera {
    fn default() -> Self {
        Self {
            transform: NORMAL,
            target: NORMAL,
            action: None,
            shake: None,
            zoomed: false,
        }
    }
}
impl Camera {
    pub fn zoom(&mut self, side: &Value, options: &Value) -> Outcome {
        let target = match side.as_str() {
            Some("LEFT") => LEFT,
            Some("RIGHT") => RIGHT,
            _ => return Err("invalid zoom side"),
        };
        if self.zoomed || options["trickSuppressed"] == true || options["bossSuppressed"] == true {
            return Ok(json!(false));
        }
        self.zoomed = true;
        self.transition(target);
        Ok(json!(true))
    }
    pub fn attack_zoom(&mut self, options: &Value) -> Outcome {
        let error = "zoom inputs required";
        let tray = integer(&options["trayType"]).ok_or(error)?;
        let tricks = safe_integer(&options["trickFlags"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let multiple = options["multipleBosses"].as_bool().ok_or(error)?;
        let left = options["zoomLeft"].as_bool().ok_or(error)?;
        let enemy = options["enemy"].as_bool().ok_or(error)?;
        let suppress = options["suppressZoom"].as_bool().ok_or(error)?;
        if tray < 5.0 || multiple {
            return Ok(json!(false));
        }
        self.zoom(
            &json!(if left { "LEFT" } else { "RIGHT" }),
            &json!({"trickSuppressed":tricks!=0.0,"bossSuppressed":enemy&&suppress}),
        )
    }
    pub fn damage_shake(&mut self, classification: &Value, flags: &Value) -> Outcome {
        let error = "damage shake inputs required";
        let kind = integer(classification).ok_or(error)?;
        let flags = safe_integer(flags).filter(|v| *v >= 0.0).ok_or(error)?;
        if kind > 4.0 && (flags / 64.0).floor() % 2.0 == 1.0 {
            self.shake(DAMAGE_AMPLITUDE)
        } else {
            Ok(json!(false))
        }
    }
    pub(super) fn normal_hit_shake(&mut self, options: u32) -> Outcome {
        if options & crate::quest::hit_options::CAMERA_SHAKE != 0 {
            self.shake(DAMAGE_AMPLITUDE)
        } else {
            Ok(json!(false))
        }
    }
    pub fn return_camera(&mut self) -> Outcome {
        if !self.zoomed {
            return Ok(json!(false));
        }
        self.zoomed = false;
        self.transition(NORMAL);
        Ok(json!(true))
    }
    pub fn reset(&mut self) {
        *self = Self::default();
    }
    fn transition(&mut self, target: Transform) {
        self.shake = None;
        self.target = target;
        self.action = Some(Action {
            elapsed: 0.0,
            start: self.transform,
            targets: vec![target],
            duration: CAMERA_SECONDS,
        });
    }
    pub fn shake(&mut self, amplitude: f64) -> Outcome {
        if !amplitude.is_finite() || amplitude < 0.0 {
            return Err("invalid shake amplitude");
        }
        let base = self.target;
        let mut targets = Vec::new();
        for cycle in 0..SHAKE_CYCLES {
            // A(k)=A0*decay^k; every target is relative to the captured camera target.
            let a = amplitude * SHAKE_DECAY.powi(cycle);
            for (x, y) in SHAKE_DIRECTIONS {
                targets.push(Transform {
                    x: base.x + x * a,
                    y: base.y + y * a,
                    scale: base.scale,
                });
            }
        }
        targets.push(base);
        self.shake = Some(Action {
            elapsed: 0.0,
            start: self.transform,
            targets,
            duration: SHAKE_STEP_SECONDS,
        });
        Ok(Value::Null)
    }
    pub fn advance(&mut self, seconds: f64) {
        if let Some(action) = self.action.as_mut() {
            let (transform, done) = action.advance(seconds);
            self.transform = transform;
            if done {
                self.action = None;
            }
        }
        if let Some(shake) = self.shake.as_mut() {
            let (transform, done) = shake.advance(seconds);
            // Preserve zoom Scale while shake replaces Position on the same presentation layer.
            self.transform.x = transform.x;
            self.transform.y = transform.y;
            if done {
                self.shake = None;
            }
        }
    }
}
