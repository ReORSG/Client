//! Published Formation CSV; levels are kept separate from battle corrections.
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const HEADER: [&str; 13] = [
    "ID",
    "Name",
    "Description",
    "GridID1",
    "Effect",
    "GridID2",
    "Effect",
    "GridID3",
    "Effect",
    "GridID4",
    "Effect",
    "GridID5",
    "Effect",
];
const MAX_LEVEL: u8 = 10;
const STAT_STEP: f32 = 0.0125;
const SKILL_STEP: f32 = 0.05;
const MAX_SKILL_POWER: f32 = MAX_LEVEL as f32 * SKILL_STEP;
const MAX_SPEED_RANK: i16 = 32;
const MAX_ATTRIBUTE: u8 = 3;

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
pub enum Scope {
    Battle,
    CastleBreak,
    Both,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stat {
    Attack,
    Defense,
    Speed,
    SkillRate,
    SkillPower,
}

#[derive(Clone, Serialize)]
pub struct Item {
    pub stat: Stat,
    pub up: bool,
    pub level: u8,
}

#[derive(Clone, Serialize)]
pub struct Effect {
    pub scope: Scope,
    pub condition_id: u8,
    pub items: Vec<Item>,
}

#[derive(Clone, Serialize)]
pub struct Formation {
    pub name: String,
    pub description: String,
    // None is an occupied NONE cell, not an absent position.
    pub positions: BTreeMap<u8, Option<Effect>>,
}

#[derive(Clone, Copy, Default)]
pub struct QuestCorrection {
    pub formation: game_logic::formation::Correction,
    pub skill_power: f32,
}

impl QuestCorrection {
    pub fn skill_effect_value(&self, value: f32) -> Result<f32, String> {
        if !value.is_finite()
            || !self.skill_power.is_finite()
            || !(-MAX_SKILL_POWER..=MAX_SKILL_POWER).contains(&self.skill_power)
        {
            return Err("invalid_formation: SkillPower value".into());
        }
        // Apply after level conversion, before effect execution, ability multipliers and final clamps.
        // adjusted effect = signed effect value * (1 + signed Formation level * .05).
        let adjusted = value * (1.0 + self.skill_power);
        if !adjusted.is_finite() {
            return Err("invalid_formation: SkillPower overflow".into());
        }
        Ok(adjusted)
    }
}

pub fn parse(text: &str) -> Result<BTreeMap<u32, Formation>, String> {
    let mut result = BTreeMap::new();
    for row in crate::serialization::csv::records(text, HEADER)? {
        if !(1..=20).contains(&row[1].encode_utf16().count()) || row[2].encode_utf16().count() > 256
        {
            return Err("invalid_formation: Name or Description length".into());
        }
        let id: u32 = crate::serialization::csv::integer(&row[0])?;
        let mut positions = BTreeMap::new();
        let mut unused = false;
        let mut previous = 0;
        for pair in row[3..].as_chunks::<2>().0 {
            if pair[0].is_empty() && pair[1].is_empty() {
                unused = true;
                continue;
            }
            let grid: u8 = crate::serialization::csv::integer(&pair[0])?;
            if unused
                || !(1..=crate::quest::runtime::placement::BOARD_SIZE).contains(&grid)
                || grid <= previous
            {
                return Err("invalid_formation: grid order or range".into());
            }
            positions.insert(grid, parse_effect(&pair[1])?);
            previous = grid;
        }
        let [_, name, description, ..] = row;
        if positions.is_empty()
            || result
                .insert(
                    id,
                    Formation {
                        name,
                        description,
                        positions,
                    },
                )
                .is_some()
        {
            return Err("invalid_formation: empty layout or duplicate ID".into());
        }
    }
    if result.is_empty() {
        return Err("invalid_formation: empty CSV".into());
    }
    Ok(result)
}

fn parse_effect(code: &str) -> Result<Option<Effect>, String> {
    if code == "NONE" {
        return Ok(None);
    }
    let fields: Vec<_> = code.split('_').collect();
    let [scope, attribute, list] = fields.as_slice() else {
        return Err("invalid_formation: effect sections".into());
    };
    let scope = match *scope {
        "BATTLE" => Scope::Battle,
        "CB" => Scope::CastleBreak,
        "BOTH" => Scope::Both,
        _ => return Err("invalid_formation: scope".into()),
    };
    let condition_id = match *attribute {
        "ALL" => 0,
        "SLASH" => 1,
        "PIERCE" => 2,
        "STRIKE" => 3,
        "RANGED" => 4,
        _ => return Err("invalid_formation: attribute".into()),
    };
    let mut seen = BTreeSet::new();
    let mut items = Vec::new();
    for token in list.split('|') {
        let item = parse_item(token)?;
        if !seen.insert(item.stat) {
            return Err("invalid_formation: duplicate stat".into());
        }
        if item.level != 0 {
            items.push(item);
        }
    }
    items.sort_by_key(|item| item.stat);
    Ok((!items.is_empty()).then_some(Effect {
        scope,
        condition_id,
        items,
    }))
}

fn parse_item(token: &str) -> Result<Item, String> {
    let (stat, tail) = [
        ("ATK", Stat::Attack),
        ("DEF", Stat::Defense),
        ("SPD", Stat::Speed),
        ("SKILLRATE", Stat::SkillRate),
        ("SKILLPOWER", Stat::SkillPower),
    ]
    .into_iter()
    .find_map(|(prefix, stat)| token.strip_prefix(prefix).map(|tail| (stat, tail)))
    .ok_or("invalid_formation: stat")?;
    let (up, amount) = if let Some(amount) = tail.strip_prefix("UP") {
        (true, amount)
    } else if let Some(amount) = tail.strip_prefix("DOWN") {
        (false, amount)
    } else {
        return Err("invalid_formation: direction".into());
    };
    let level: u8 = crate::serialization::csv::integer(amount)?;
    if level > MAX_LEVEL || amount != level.to_string() {
        return Err("invalid_formation: level or unsupported direction".into());
    }
    Ok(Item { stat, up, level })
}

impl Formation {
    pub fn validate_positions(&self, positions: &[u8]) -> Result<(), String> {
        let unique: BTreeSet<_> = positions.iter().copied().collect();
        if positions.is_empty()
            || positions.len() > game_logic::formation::MAX_PARTY_SIZE
            || unique.len() != positions.len()
            || positions
                .iter()
                .any(|grid| !self.positions.contains_key(grid))
        {
            return Err("invalid_formation: party positions".into());
        }
        Ok(())
    }

    pub fn quest_correction(&self, grid: u8, attribute: u8) -> Result<QuestCorrection, String> {
        if attribute > MAX_ATTRIBUTE {
            return Err("invalid_formation: character attribute".into());
        }
        let effect = self
            .positions
            .get(&grid)
            .ok_or("invalid_formation: unoccupied grid")?;
        let mut result = QuestCorrection::default();
        let Some(effect) = effect else {
            return Ok(result);
        };
        if effect.scope == Scope::CastleBreak
            || (effect.condition_id != 0 && effect.condition_id != attribute + 1)
        {
            return Ok(result);
        }
        for item in &effect.items {
            // ATK/DEF = signed level * .0125; automatic Skill rate = level * .05.
            // SpeedRank 0 is fastest, so UP contributes -level and DOWN +level.
            let signed = f32::from(item.level) * if item.up { 1.0 } else { -1.0 };
            match item.stat {
                Stat::Attack => result.formation.attack = signed * STAT_STEP,
                Stat::Defense => result.formation.defense = signed * STAT_STEP,
                Stat::Speed => result.formation.speed = -signed,
                Stat::SkillRate => result.formation.skill_activation_rate = signed * SKILL_STEP,
                Stat::SkillPower => result.skill_power = signed * SKILL_STEP,
            }
        }
        Ok(result)
    }
}

pub fn corrected_speed(
    base: u8,
    correction: &game_logic::formation::Correction,
) -> Result<u8, String> {
    if i16::from(base) > MAX_SPEED_RANK
        || !correction.speed.is_finite()
        || correction.speed.fract() != 0.0
        || correction.speed.abs() > f32::from(MAX_LEVEL)
    {
        return Err("invalid_formation: speed".into());
    }
    // Final SpeedRank = clamp(base + signed rank delta, 0, 32).
    Ok((i16::from(base) + correction.speed as i16).clamp(0, MAX_SPEED_RANK) as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn published_effects_allow_both_directions_for_all_five_stats() {
        for stat in ["ATK", "DEF", "SPD", "SKILLRATE", "SKILLPOWER"] {
            for (direction, up) in [("UP", true), ("DOWN", false)] {
                let item = parse_item(&format!("{stat}{direction}10")).unwrap();
                assert_eq!(item.up, up);
                assert_eq!(item.level, 10);
                assert!(parse_item(&format!("{stat}{direction}11")).is_err());
            }
        }
    }
}
