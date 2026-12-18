use super::Outcome;
use serde_json::{Value, json};

pub(crate) const FALLBACK: &str = "effect_xx_xx";

pub(crate) fn candidate_name(effect: Option<i32>, special: bool, side: &str) -> String {
    let effect = effect.filter(|value| *value > 0);
    let suffix = if effect.is_some() && special {
        "b"
    } else {
        side
    };
    let effect = effect.unwrap_or(11);
    format!("effect_hit_{effect:02}_{suffix}")
}

pub fn select(input: &Value, resolved: Option<&Value>) -> Outcome {
    let error = "Resolved attack effect inputs required";
    if input["hasTarget"].as_bool().ok_or(error)? {
        // An existing individual target retains the already selected motion/effect/timing.
        return Ok(json!({"reuse":true}));
    }
    let effect = match input.get("animationEffect").ok_or(error)? {
        Value::Null => None,
        value => Some(i32::try_from(value.as_i64().ok_or(error)?).map_err(|_| error)?),
    };
    let boss = input["bossType"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .ok_or(error)?;
    let tray = input["trayType"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .ok_or(error)?;
    let side = match input["side"].as_str() {
        Some("LEFT") => "l",
        Some("RIGHT") => "r",
        _ => return Err(error),
    };
    let special = boss > 1 && tray > 4;
    let name = candidate_name(effect, special, side);
    let motion = if special { "attack2" } else { "attack" };
    let Some(resolved) = resolved else {
        return Ok(json!({"reuse":false,"motion":motion,"effect":name,"fallback":FALLBACK}));
    };
    let available = resolved
        .as_object()
        .ok_or("Invalid resolved attack effects")?;
    let Some((effect, movements)) = available
        .get(&name)
        .map(|value| (name.as_str(), value))
        .or_else(|| available.get(FALLBACK).map(|value| (FALLBACK, value)))
    else {
        return Ok(json!({"reuse":false,"motion":motion,"effect":null,
            "timing":{"start":0,"span":0,"spanFlip":0}}));
    };
    let timing = super::animation_assets::hit_timing(movements)?;
    Ok(json!({"reuse":false,"motion":motion,"effect":effect,"timing":timing}))
}
