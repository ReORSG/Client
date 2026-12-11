mod attack_component;
mod battle_values;
mod main_component;
pub use battle_values::{AdditionalEffect, BattleValues};
pub use main_component::QuestMainComponent;
pub(crate) use main_component::attribute;

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

use crate::assets::skill_code::{MAX_EFFECT_LEVEL, MainEffect, SubEffect};

const MAX_PROBABILITY_LEVEL: u8 = 5;
// Skill CSV: granted counter, taunt and pursuit react at 100%.
const GRANTED_REACTION_RATE_PERMILLE: u16 = 1000;

pub(super) const HEADER: [&str; 8] = [
    "ID",
    "Name",
    "Description",
    "MainEffect",
    "SubEffect",
    "MainEffectLevel",
    "SubEffectLevel",
    "ProbabilityLevel",
];

pub fn parse_published_csv(text: &str) -> Result<Vec<SkillSource>, String> {
    let mut records = Vec::new();
    for row in crate::serialization::csv::records(text, HEADER)? {
        let [
            id,
            name,
            description,
            main_effect,
            sub_effect,
            main,
            sub,
            probability,
        ] = row;
        let id = crate::serialization::csv::integer(&id)?;
        let level = |column, value| {
            crate::serialization::csv::optional_level(value)
                .map_err(|error| format!("SkillID={id} {column}: {error}"))
        };
        records.push(SkillSource {
            id,
            name,
            description,
            main_effect,
            sub_effects: if sub_effect.is_empty() {
                Vec::new()
            } else {
                sub_effect.split('+').map(str::to_owned).collect()
            },
            main_effect_level: level("MainEffectLevel", &main)?,
            sub_effect_level: level("SubEffectLevel", &sub)?,
            probability_level: level("ProbabilityLevel", &probability)?,
        });
    }
    validate_skills(&records)?;
    if records.is_empty() {
        return Err("invalid_csv: empty Skill master".into());
    }
    records.sort_by_key(|record| record.id);
    Ok(records)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SkillSource {
    pub id: u32,
    pub name: String,
    pub description: String,
    pub main_effect: String,
    pub sub_effects: Vec<String>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub main_effect_level: Option<u8>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub sub_effect_level: Option<u8>,
    #[serde(deserialize_with = "crate::quest::data::present_option")]
    pub probability_level: Option<u8>,
}

impl SkillSource {
    pub fn validate(&self) -> Result<(), String> {
        let error = |column: &str, reason: &str| {
            format!(
                "SkillID={} {column}: {reason} (MainEffect={})",
                self.id, self.main_effect
            )
        };
        if self.id == 0 || self.id == u32::MAX {
            return Err(error("ID", "reserved_id"));
        }
        let main = MainEffect::parse(&self.main_effect)
            .ok_or_else(|| error("MainEffect", "unknown_code"))?;
        let mut requires_sub_level = false;
        let mut double_damage = false;
        let mut requires_probability = main.requires_probability();
        for code in &self.sub_effects {
            let effect =
                SubEffect::parse(code).ok_or_else(|| error("SubEffect", "unknown_code"))?;
            if effect == SubEffect::DoubleDamage {
                if double_damage || !matches!(main, MainEffect::Attack(_)) {
                    return Err(error("SubEffect", "invalid_damage_x2_combination"));
                }
                double_damage = true;
            }
            requires_sub_level |= effect.requires_level();
            requires_probability |= effect.requires_probability();
            if effect == SubEffect::RandomStatus && self.probability_level.is_none() {
                return Err(error("ProbabilityLevel", "required_level_missing"));
            }
        }
        let main_max = main.maximum_level();
        for (column, value, max) in [
            ("MainEffectLevel", self.main_effect_level, main_max),
            ("SubEffectLevel", self.sub_effect_level, MAX_EFFECT_LEVEL),
            (
                "ProbabilityLevel",
                self.probability_level,
                MAX_PROBABILITY_LEVEL,
            ),
        ] {
            if value.is_some_and(|level| level > max) {
                return Err(error(column, "out_of_range"));
            }
        }
        if main.requires_level() && self.main_effect_level.is_none_or(|level| level == 0) {
            return Err(error("MainEffectLevel", "required_level_missing"));
        }
        if requires_sub_level && self.sub_effect_level.is_none_or(|level| level == 0) {
            return Err(error("SubEffectLevel", "required_level_missing"));
        }
        if requires_probability && self.probability_level.is_none_or(|level| level == 0) {
            return Err(error("ProbabilityLevel", "required_level_missing"));
        }
        Ok(())
    }

    pub fn fixed_damage_ability_enabled(&self) -> Option<bool> {
        match MainEffect::parse(&self.main_effect) {
            Some(MainEffect::Attack(code)) if code.fixed_damage => Some(
                self.main_effect != "FLAT_ENEMY_ONE_ATTACK"
                    || !self.sub_effects.iter().any(|code| code == "SELF_DAMAGE"),
            ),
            _ => None,
        }
    }

    pub fn reaction_rate_permille(&self) -> Option<u16> {
        match MainEffect::parse(&self.main_effect) {
            Some(MainEffect::Counter | MainEffect::Taunt | MainEffect::FollowUpFriend) => {
                Some(GRANTED_REACTION_RATE_PERMILLE)
            }
            _ => None,
        }
    }

    pub fn unresolved_rule(&self) -> Option<&'static str> {
        if self
            .sub_effects
            .iter()
            .any(|code| code == "IGNORE_ENEMY_DEF")
            && !matches!(MainEffect::parse(&self.main_effect), Some(MainEffect::Attack(code)) if !code.fixed_damage)
        {
            Some("IGNORE_ENEMY_DEF_REQUIRES_RATE")
        } else {
            None
        }
    }
}

pub fn validate_skills(records: &[SkillSource]) -> Result<(), String> {
    let mut ids = BTreeSet::new();
    for record in records {
        record.validate()?;
        if !ids.insert(record.id) {
            return Err(format!("SkillID={} ID: duplicate_id", record.id));
        }
    }
    Ok(())
}
