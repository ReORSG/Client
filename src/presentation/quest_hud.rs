use serde::Serialize;

use crate::serialization::value::MAX_SAFE_INTEGER;

const GLYPH_SPACING: f64 = 36.0;
const NUMBER_FADE: f64 = 0.3;
const NUMBER_HOLD: f64 = 0.5;
const NUMBER_RISE_RATE: f64 = 50.0;
const HP_TRAIL_DELAY: f64 = 0.1;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum NumberFont {
    Damage,
    Heal,
    MaximumHp,
    Wait,
}

#[derive(Serialize)]
pub struct Glyph {
    pub frame: String,
    pub x: f64,
}

pub fn number_glyphs(font: NumberFont, amount: f64, hit_flags: u32) -> Option<Vec<Glyph>> {
    if !(0.0..=MAX_SAFE_INTEGER as f64).contains(&amount) {
        return None;
    }
    let digits = (amount.trunc() as u64).to_string();
    if font == NumberFont::Damage && hit_flags & (1 << 2) != 0
        || font == NumberFont::Wait && wait_number(amount).is_none()
    {
        return Some(Vec::new());
    }
    let frames = match font {
        NumberFont::Damage => "q7_damage000",
        NumberFont::Heal => "q7_kaifuku000",
        NumberFont::MaximumHp => "q7_hpup000",
        NumberFont::Wait => "q5_bar500",
    };
    let glyphs = (font == NumberFont::MaximumHp && amount > 0.0)
        .then_some('p')
        .into_iter()
        .chain(digits.chars());
    let count = digits.len() + usize::from(font == NumberFont::MaximumHp && amount > 0.0);
    Some(
        glyphs
            .enumerate()
            .map(|(index, glyph)| Glyph {
                frame: format!("{frames}{glyph}.png"),
                // Position = spacing × (index − (glyph count − 1) / 2).
                x: GLYPH_SPACING * (index as f64 - (count as f64 - 1.0) / 2.0),
            })
            .collect(),
    )
}

#[derive(Clone, Copy)]
enum NumberPhase {
    Delay,
    Appear,
    Hold,
    Disappear,
    Done,
}

pub struct NumberAnimation {
    phase: NumberPhase,
    elapsed: f64,
    delay: f64,
    pub y: f64,
}

impl NumberAnimation {
    pub fn new(font: NumberFont, extra_delay: f64) -> Option<Self> {
        if !extra_delay.is_finite() || extra_delay < 0.0 || font == NumberFont::Wait {
            return None;
        }
        let delay = if matches!(font, NumberFont::Heal | NumberFont::MaximumHp) {
            // Recovery display starts after the base 0.4 seconds plus the confirmed caller delay.
            0.4 + extra_delay
        } else {
            0.0
        };
        Some(Self {
            phase: if delay > 0.0 {
                NumberPhase::Delay
            } else {
                NumberPhase::Appear
            },
            elapsed: 0.0,
            delay,
            y: 0.0,
        })
    }

    pub fn advance(&mut self, dt: f64) {
        if !dt.is_finite() || dt < 0.0 {
            return;
        }
        let next = match self.phase {
            NumberPhase::Delay => (self.delay, NumberPhase::Appear),
            NumberPhase::Appear => (NUMBER_FADE, NumberPhase::Hold),
            NumberPhase::Hold => (NUMBER_HOLD, NumberPhase::Disappear),
            NumberPhase::Disappear => (NUMBER_FADE, NumberPhase::Done),
            NumberPhase::Done => return,
        };
        if matches!(self.phase, NumberPhase::Appear | NumberPhase::Disappear) {
            // Rise = 50 logical pixels per second × the presentation frame interval.
            self.y += NUMBER_RISE_RATE * dt;
        }
        self.elapsed += dt;
        if self.elapsed >= next.0 {
            self.phase = next.1;
            self.elapsed = 0.0;
        }
    }

    pub fn opacity(&self) -> Option<f64> {
        // Alpha = elapsed / fade duration on entry and its complement on exit.
        match self.phase {
            NumberPhase::Delay | NumberPhase::Done => None,
            NumberPhase::Appear => Some(self.elapsed / NUMBER_FADE),
            NumberPhase::Hold => Some(1.0),
            NumberPhase::Disappear => Some(1.0 - self.elapsed / NUMBER_FADE),
        }
    }
}

pub fn interpolated_hp(previous: f64, target: f64, elapsed: f64) -> f64 {
    // After the wait, step = elapsed movement time × abs(previous − target), clamped at the target.
    let movement = (elapsed - HP_TRAIL_DELAY).clamp(0.0, 1.0);
    if movement == 1.0 {
        return target;
    }
    super::lerp(previous, target, movement)
}

#[derive(Clone, Copy)]
pub enum HpBar {
    Field,
    Ally,
    Boss,
}

impl HpBar {
    pub fn frames(self) -> [&'static str; 2] {
        match self {
            Self::Field => ["q5_bar0000.png", "q5_bar6000.png"],
            Self::Ally => ["q7_hpbar_0000.png", "q7_hpbar_0001.png"],
            Self::Boss => ["q7_boss_pnl0000.png", "q7_boss_pnl0001.png"],
        }
    }
}

pub fn ally_hp_fill(current: u32, maximum: u32) -> Option<(f64, bool)> {
    if maximum == 0 || current > maximum {
        return None;
    }
    // Fill = current HP / maximum HP.
    Some((
        f64::from(current) / f64::from(maximum),
        critical_hp(current as f32, maximum as f32),
    ))
}

pub(crate) fn critical_hp(current: f32, maximum: f32) -> bool {
    if maximum <= 0.0 {
        return false;
    }
    // Critical HP uses the f32 ratio HP / maximum HP with epsilon equality at 0.2.
    let ratio = current / maximum;
    ratio < 0.2 || (ratio - 0.2).abs() < f32::EPSILON
}

pub(crate) fn wait_number(remaining: f64) -> Option<u8> {
    // Countdown digits use seconds truncated toward zero, with only 1–5 visible.
    let seconds = remaining.trunc();
    (1.0..=5.0).contains(&seconds).then_some(seconds as u8)
}

pub fn wait_mask_position(remaining: f64, maximum: f64, width: f64) -> Option<f64> {
    if !maximum.is_finite()
        || !width.is_finite()
        || width < 0.0
        || remaining <= 0.0
        || !(0.0..=maximum).contains(&remaining)
    {
        return None;
    }
    // Mask X = 16 + width * (1 - remaining seconds / maximum wait seconds).
    Some(16.0 + width * (1.0 - remaining / maximum))
}

pub fn special_damage_effect(bit: u8) -> Option<&'static str> {
    match bit {
        9 => Some("effect_damage_01"),
        10 => Some("effect_damage_02"),
        11 => Some("effect_damage_03"),
        8 => Some("effect_damage_11"),
        7 => Some("effect_damage_12"),
        12 => Some("effect_damage_13"),
        14 => Some("effect_damage_15"),
        15 => Some("effect_damage_16"),
        16 => Some("effect_damage_17"),
        17 | 21 => Some("effect_damage_23"),
        18 => Some("effect_damage_19"),
        19 => Some("effect_damage_21"),
        20 => Some("effect_damage_22"),
        _ => None,
    }
}

pub fn status_icon_candidates(active: &[u8]) -> [Vec<&'static str>; 2] {
    let frames = |ordered: &[(u8, &'static str)]| {
        ordered
            .iter()
            .filter_map(|&(id, frame)| active.contains(&id).then_some(frame))
            .collect()
    };
    [
        frames(&[
            (4, "q7_smark00.png"),
            (6, "q7_smark10.png"),
            (10, "q7_smark20.png"),
            (8, "q7_smark30.png"),
        ]),
        frames(&[(5, "q7_smark01.png"), (7, "q7_smark11.png")]),
    ]
}
