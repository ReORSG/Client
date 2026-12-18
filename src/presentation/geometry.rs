use super::{Outcome, Point, point};
use crate::serialization::value::{integer, number, safe_integer};
use serde_json::{Value, json};

const BODY_RADIUS_SQUARED: f64 = 9216.0;
const FACE_RADIUS_SQUARED: f64 = 14400.0;
pub const CHARACTER_SCALE: f64 = 0.8;
pub const CENTER_Y: f64 = 84.0;
pub const HEAD_Y: f64 = 204.0;

pub fn dispatch(method: &str, args: &Value) -> Outcome {
    match method {
        "fieldPosition" => field(args, false),
        "fieldPointer" => field(args, true),
        "characterOffsets" => offsets(&args[0]),
        "armatureAnchor" => anchor(&args[0]),
        "localZOrder" => draw_order(&args[0], &args[1]),
        "bodyHit" => body_hit(&args[0], &args[1], &args[2]),
        "nearestFace" => nearest_face(&args[0], &args[1]),
        "attackDestination" => attack_destination(&args[0]),
        "attackEffect" => super::attack_effect::select(&args[0], args.get(1)),
        "hitDelay" => hit_delay(&args[0]).map(|v| json!(v)),
        "normalHitOptions" => normal_hit_options(&args[0]),
        "formationPosition" => formation(&args[0], &args[1], &args[2]),
        "viewOffset" => view_offset(&args[0], &args[1], &args[2]),
        "portraitRect" => portrait_rect(&args[0], &args[1], &args[2]),
        _ => Err("unknown geometry operation"),
    }
}

pub(super) fn portrait_rect(width: &Value, height: &Value, side: &Value) -> Outcome {
    let positive = |value| {
        number(value)
            .filter(|v| *v > 0.0)
            .ok_or("invalid portrait dimensions")
    };
    let width = positive(width)?;
    let height = positive(height)?;
    let side = positive(side)?;
    // Scale both axes by side / max(width, height), then center the scaled rectangle.
    let scale = side / width.max(height);
    let width = width * scale;
    let height = height * scale;
    Ok(json!([
        (side - width) / 2.0,
        (side - height) / 2.0,
        width,
        height
    ]))
}

fn field(args: &Value, inverse: bool) -> Outcome {
    let error = if inverse {
        "invalid field inverse"
    } else {
        "invalid field transform"
    };
    let position = point(&args[0]).ok_or(error)?;
    let transform = FieldTransform::new(&args[1], &args[2], &args[3]).ok_or(error)?;
    let output = if inverse {
        transform.unproject(position)
    } else {
        transform.project(position)
    };
    Ok(json!(output))
}

pub(crate) struct FieldTransform {
    origin: Point,
    half_width: f64,
    half_height: f64,
    camera: Point,
    scale: f64,
}

impl FieldTransform {
    pub(crate) fn new(origin: &Value, size: &Value, camera: &Value) -> Option<Self> {
        Some(Self {
            origin: point(origin)?,
            // The viewport center offset is half the width and half the height.
            half_width: number(&size["width"]).filter(|v| *v > 0.0)? / 2.0,
            half_height: number(&size["height"]).filter(|v| *v > 0.0)? / 2.0,
            camera: point(camera)?,
            scale: number(&camera["scale"]).filter(|v| *v != 0.0)?,
        })
    }

    fn unproject(&self, p: Point) -> Point {
        // Field point = (screen point - camera translation - viewport center) / scale - origin.
        Point {
            x: (p.x - self.camera.x - self.half_width) / self.scale - self.origin.x,
            y: (p.y - self.camera.y - self.half_height) / self.scale - self.origin.y,
        }
    }

    pub(crate) fn project(&self, p: Point) -> Point {
        // Screen point = camera translation + viewport center + scale * (field point + origin).
        Point {
            x: self.camera.x + self.half_width + self.scale * (p.x + self.origin.x),
            y: self.camera.y + self.half_height + self.scale * (p.y + self.origin.y),
        }
    }
}

pub fn offsets(options: &Value) -> Outcome {
    let error = "invalid bone offset";
    let scale = options
        .get("scale")
        .map(number)
        .unwrap_or(Some(CHARACTER_SCALE))
        .filter(|v| *v >= 0.0)
        .ok_or(error)?;
    let mid = options
        .get("mid")
        .map(point)
        .unwrap_or(Some(Point {
            x: 0.0,
            y: CENTER_Y,
        }))
        .ok_or(error)?;
    let top = options
        .get("top")
        .map(point)
        .unwrap_or(Some(Point { x: 0.0, y: HEAD_Y }))
        .ok_or(error)?;
    // Scale each bone offset once; only center coordinates truncate toward zero.
    Ok(
        json!({"center":{"x":(mid.x*scale).trunc(),"y":(mid.y*scale).trunc()},
        "head":{"x":top.x*scale,"y":top.y*scale}}),
    )
}

fn anchor(bounds: &Value) -> Outcome {
    let error = "invalid armature bounds";
    let p = point(bounds).ok_or(error)?;
    let width = number(&bounds["width"])
        .filter(|v| *v >= 0.0)
        .ok_or(error)?;
    let height = number(&bounds["height"])
        .filter(|v| *v >= 0.0)
        .ok_or(error)?;
    // Offset=(-bx,-by); normalized anchor divides by each nonzero extent.
    Ok(
        json!({"offset":{"x":-p.x,"y":-p.y}, "anchor": if width != 0.0 && height != 0.0 {
        json!({"x":-p.x/width,"y":-p.y/height}) } else { Value::Null }}),
    )
}

pub fn draw_order(position: &Value, flags: &Value) -> Outcome {
    let error = "draw ordering inputs required";
    let p = point(position).ok_or(error)?;
    let side = flags["sideFlag"].as_bool().ok_or(error)?;
    let state = integer(&flags["state"]).ok_or(error)?;
    let boss = integer(&flags["bossType"]).ok_or(error)?;
    if flags["dead"] == true {
        return Ok(Value::Null);
    }
    Ok(json!(draw_priority(p, side, state, boss)))
}

pub(crate) fn draw_priority(p: Point, side: bool, state: f64, boss: f64) -> Option<f64> {
    // Priority = 10*(100*clamp(900-trunc(y),0,1079)+clamp(trunc((trunc(x)+160)/16),0,99)).
    let py = (900.0 - p.y.trunc()).clamp(0.0, 1079.0);
    let px = ((p.x.trunc() + 160.0) / 16.0).trunc().clamp(0.0, 99.0);
    let priority = if state == 2.0 && boss > 1.0 {
        1080000.0
    } else {
        10.0 * (100.0 * py + px)
    };
    (priority > 0.0).then_some(priority + if side { 1300002.0 } else { 1300001.0 })
}

pub fn body_hit(pointer: &Value, position: &Value, center: &Value) -> Outcome {
    let error = "invalid hit coordinates";
    let a = point(pointer).ok_or(error)?;
    let b = point(position).ok_or(error)?;
    let c = point(center).ok_or(error)?;
    // Squared distance to scaled center, inclusive radius 96.
    let distance = (a.x - b.x - c.x).powi(2) + (a.y - b.y - c.y).powi(2);
    Ok(json!(if distance <= BODY_RADIUS_SQUARED {
        distance
    } else {
        -1.0
    }))
}

fn nearest_face(pointer: &Value, targets: &Value) -> Outcome {
    let error = "invalid face targets";
    let p = point(pointer).ok_or(error)?;
    let targets = targets.as_array().ok_or(error)?;
    let mut nearest = Value::Null;
    let mut distance = FACE_RADIUS_SQUARED;
    for target in targets {
        let t = point(&target["position"]).ok_or(error)?;
        // Strict radius 120; equal distances keep input order.
        let candidate = (p.x - t.x).powi(2) + (p.y - t.y).powi(2);
        if candidate < distance {
            distance = candidate;
            nearest = target["id"].clone();
        }
    }
    Ok(nearest)
}

pub fn attack_destination(options: &Value) -> Outcome {
    let kind = integer(&options["type"]).ok_or("attack type/target required")?;
    let has_target = options["hasTarget"]
        .as_bool()
        .ok_or("attack type/target required")?;
    let d = if has_target && (kind == 2.0 || (kind == 3.0 && options["followUp"] == true)) {
        integer(&options["gridAxis"])
            .filter(|v| (0.0..=2.0).contains(v))
            .ok_or("target grid axis required")?
            - 1.0
    } else if has_target && kind == 3.0 {
        let flags = safe_integer(&options["targetFlags"])
            .filter(|v| *v >= 0.0)
            .ok_or("target flags required")?;
        if flags % 2.0 == 1.0 { 0.5 } else { -0.5 }
    } else {
        0.0
    };
    // Destination = CENTER + (-104*d, 52*d), without target averaging.
    Ok(json!({"x":-94.0-104.0*d,"y":-93.0+52.0*d}))
}

pub fn hit_delay(options: &Value) -> Result<f64, &'static str> {
    if let Some(skill) = skill_timing(options)? {
        return skill.delay().map(f64::from);
    }
    normal_hit_delay(options)
}

pub(super) use crate::quest::hit_options::BYPASS_DAMAGE_LOCK;
const ESCAPE: u32 = 256;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NormalHitRecord {
    target_instance_id: u32,
    outcome: NormalHitOutcome,
    options: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum NormalHitOutcome {
    Calculated,
    Evaded,
    Other,
}

fn normal_hit_options(records: &Value) -> Outcome {
    let records: Vec<NormalHitRecord> =
        serde::Deserialize::deserialize(records).map_err(|_| "invalid normal attack records")?;
    let mut reacted = crate::quest::hit_options::NormalHitReactions::default();
    let mut options = Vec::with_capacity(records.len());
    for record in records {
        if record.target_instance_id == 0 {
            return Err("invalid normal attack target");
        }
        let mut flags = record.options;
        if matches!(record.outcome, NormalHitOutcome::Evaded) {
            flags |= ESCAPE;
        }
        if matches!(
            record.outcome,
            NormalHitOutcome::Calculated | NormalHitOutcome::Evaded
        ) {
            flags |= reacted.record(record.target_instance_id);
        }
        options.push(flags);
    }
    Ok(json!(options))
}

pub(super) fn damage_timing(timing: &Value) -> Result<(f64, u32), &'static str> {
    let mut options = timing["options"]
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .ok_or("damage options required")?;
    let Some(skill) = skill_timing(timing)? else {
        return Ok((normal_hit_delay(timing)?, options));
    };
    let damage = number(&timing["damage"]).ok_or("confirmed Skill damage required")?;
    if skill.timing_gate == 0 && damage >= 0.0 {
        options |= BYPASS_DAMAGE_LOCK;
    }
    Ok((f64::from(skill.delay()?), options))
}

fn skill_timing(timing: &Value) -> Result<Option<SkillTiming>, &'static str> {
    timing
        .get("skillTiming")
        .map(|skill| {
            serde::Deserialize::deserialize(skill).map_err(|_| "invalid attack Skill timing")
        })
        .transpose()
}

fn normal_hit_delay(options: &Value) -> Result<f64, &'static str> {
    let error = "hit timing inputs required";
    let kind = integer(&options["type"]).ok_or(error)?;
    let side = options["sideFlag"].as_bool().ok_or(error)?;
    let [start, span, flip] = normal_effect_delays(options)?;
    let coefficient = if kind == 1.0 || kind == 4.0 {
        let gx = integer(&options["gx"])
            .filter(|v| (0.0..=2.0).contains(v))
            .ok_or("GX required")?;
        if side { gx } else { 2.0 - gx }
    } else if kind == 2.0 {
        integer(&options["gy"])
            .filter(|v| (0.0..=2.0).contains(v))
            .ok_or("GY required")?
    } else {
        return Ok(start);
    };
    // Delay = start + selected span * directional target-order coefficient.
    Ok(start
        + if flip != 0.0 {
            flip * (2.0 - coefficient)
        } else {
            span * coefficient
        })
}

fn normal_effect_delays(options: &Value) -> Result<[f64; 3], &'static str> {
    let error = "hit timing inputs required";
    let timing = match options.get("attackEffect") {
        Some(effect) => match effect.get("effect") {
            // A resolved missing effect has no Movement. Ignore all previously supplied delays.
            Some(Value::Null) => return Ok([0.0; 3]),
            Some(Value::String(_)) => effect.get("timing").ok_or(error)?,
            _ => return Err(error),
        },
        None => options,
    };
    let delay = |key: &str| {
        number(&timing[key])
            .filter(|value| *value >= 0.0)
            .ok_or(error)
    };
    Ok([delay("start")?, delay("span")?, delay("spanFlip")?])
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SkillTiming {
    movements: Vec<Value>,
    timing_gate: u8,
    range: SkillTimingRange,
    gx: u8,
    gy: u8,
    representative_gx: u8,
    representative_gy: u8,
    side_flag: bool,
    record_index: u32,
    hit_group_index: u32,
    repeat_count: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum SkillTimingRange {
    HorizontalRow,
    VerticalColumn,
    CrossShape,
    XShape,
    Other,
}

impl SkillTiming {
    fn delay(&self) -> Result<f32, &'static str> {
        let invalid = "invalid attack Skill timing";
        if [
            self.gx,
            self.gy,
            self.representative_gx,
            self.representative_gy,
        ]
        .into_iter()
        .any(|axis| axis > 2)
            || self.timing_gate > 1
            || self.hit_group_index >= self.repeat_count
        {
            return Err(invalid);
        }
        let seconds = |name| super::animation_assets::movement_seconds(&self.movements, name);
        let start = seconds("blank")?;
        let span = seconds("span")?;
        let repeat_span = seconds("span_repeat")?;
        let mut position_spans = [0.0; 9];
        for (slot, name) in position_spans.iter_mut().zip([
            "span1", "span2", "span3", "span4", "span5", "span6", "span7", "span8", "span9",
        ]) {
            *slot = seconds(name)?;
        }
        let column = if self.side_flag { self.gx } else { 2 - self.gx };
        // D = B + P[3*GY + column], or fma(S, coefficient, B).
        let base = if position_spans.iter().any(|&seconds| seconds != 0.0) {
            start + position_spans[usize::from(3 * self.gy + column)]
        } else {
            let coefficient = if self.timing_gate == 1 {
                self.record_index as f32
            } else {
                match self.range {
                    SkillTimingRange::HorizontalRow => f32::from(column),
                    SkillTimingRange::VerticalColumn => f32::from(self.gy),
                    SkillTimingRange::CrossShape | SkillTimingRange::XShape => f32::from(u8::from(
                        (self.representative_gx, self.representative_gy) != (1, 1),
                    )),
                    SkillTimingRange::Other => 0.0,
                }
            };
            span.mul_add(coefficient, start)
        };
        // For multiple groups, D_final = fma(R, group_index, D).
        let delay = if self.repeat_count > 1 {
            repeat_span.mul_add(self.hit_group_index as f32, base)
        } else {
            base
        };
        if !delay.is_finite() {
            return Err(invalid);
        }
        Ok(delay)
    }
}

pub(crate) fn formation_grid(position: game_logic::formation::Position) -> (u8, u8) {
    use game_logic::formation::GRID_SIZE;
    // Display index = 9 − slot, c = index mod 3, r = floor(index / 3).
    let index = GRID_SIZE * GRID_SIZE - position.value();
    (index % GRID_SIZE, index / GRID_SIZE)
}

fn formation(grid: &Value, field: &Value, reversed: &Value) -> Outcome {
    let error = "invalid field position";
    let grid = integer(grid)
        .filter(|v| (1.0..=9.0).contains(v))
        .ok_or(error)?;
    let (x, y, reverse) = match field.as_str() {
        Some("LEFT") => (-288.0, 4.0, false),
        Some("RIGHT") => (100.0, -190.0, true),
        Some("CENTER") => (-94.0, -93.0, reversed.as_bool().ok_or(error)?),
        _ => return Err(error),
    };
    let (column, row) =
        formation_grid(game_logic::formation::Position::new(grid as u8).map_err(|_| error)?);
    // u = c − 1, v = r − 1; reverse v only.
    let u = f64::from(column) - 1.0;
    let v = (f64::from(row) - 1.0) * if reverse { -1.0 } else { 1.0 };
    Ok(json!({"x":x+104.0*(v-u),"y":y+52.0*(u+v)}))
}

fn view_offset(world: &Value, origin: &Value, size: &Value) -> Outcome {
    let error = "invalid view offset";
    let p = point(world).ok_or(error)?;
    let o = point(origin).ok_or(error)?;
    let w = number(&size["width"]).filter(|v| *v >= 0.0).ok_or(error)?;
    let h = number(&size["height"]).filter(|v| *v >= 0.0).ok_or(error)?;
    // Offset = world + origin + half logical display size.
    Ok(json!({"x":p.x+o.x+w/2.0,"y":p.y+o.y+h/2.0}))
}
