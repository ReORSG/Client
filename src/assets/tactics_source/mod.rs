mod codes;
use crate::serialization::csv;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize)]
pub struct Effect {
    pub target: String,
    pub code: String,
    pub level: u8,
}
#[derive(Serialize)]
pub struct TacticsSource {
    pub name: String,
    pub description: String,
    pub tp_cost: u8,
    pub limit_type: String,
    pub limit: u32,
    pub duration_seconds: Option<u32>,
    pub effects: Vec<Effect>,
    pub talent: bool,
    pub icon_id: u32,
}

pub(super) const HEADER: [&str; 11] = [
    "ID",
    "Name",
    "Description",
    "TP",
    "Target",
    "LimitType",
    "Limit",
    "Effect",
    "EffectLevel",
    "Talent",
    "IconID",
];

pub fn parse(text: &str) -> Result<BTreeMap<u32, TacticsSource>, String> {
    let mut result = BTreeMap::new();
    for [
        id,
        name,
        description,
        tp,
        targets,
        limit_type,
        limit,
        effects,
        levels,
        talent,
        icon_id,
    ] in csv::records(text, HEADER)?
    {
        let id: u32 = csv::integer(&id)?;
        let tp_cost: u8 = csv::integer(&tp)?;
        let talent: u8 = csv::integer(&talent)?;
        if !(1..=u32::from(u16::MAX)).contains(&id) || tp_cost > 100 || talent > 1 {
            return Err("invalid published Tactics identity, TP or Talent".into());
        }
        let limit: u32 = if limit.is_empty() {
            0
        } else {
            csv::integer(&limit)?
        };
        let duration_seconds = match limit_type.as_str() {
            "" if limit == 0 => None,
            // Time is authored in minutes; runtime duration in seconds = Limit * 60.
            "Time" if limit > 0 => Some(limit.checked_mul(60).ok_or("Tactics duration overflow")?),
            "Count" if limit > 0 => None,
            _ => return Err("invalid Tactics LimitType/Limit".into()),
        };
        let targets: Vec<_> = targets.split('|').collect();
        let effects: Vec<_> = effects.split('|').collect();
        let levels: Vec<_> = levels.split('|').collect();
        if effects.len() > 256 || targets.len() != effects.len() || levels.len() != effects.len() {
            return Err("invalid Tactics compound effect lengths".into());
        }
        let effects = targets
            .into_iter()
            .zip(effects)
            .zip(levels)
            .map(|((target, code), level)| {
                let level: u8 = csv::integer(level)?;
                if !codes::target(target)
                    || !codes::effect(code)
                    || level > if code.ends_with("_CHANCE") { 5 } else { 7 }
                {
                    return Err("invalid Tactics effect code or level".into());
                }
                Ok(Effect {
                    target: target.to_owned(),
                    code: code.to_owned(),
                    level,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        let record = TacticsSource {
            name,
            description,
            tp_cost,
            limit_type,
            limit,
            duration_seconds,
            effects,
            talent: talent == 1,
            icon_id: csv::integer(&icon_id)?,
        };
        if result.insert(id, record).is_some() {
            return Err("duplicate Tactics ID".into());
        }
    }
    Ok(result)
}
