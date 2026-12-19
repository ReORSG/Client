//! Confirmed wire contracts; file locations and production records are supplied by the caller.
use crate::serialization::{json::canonical_unsigned_spelling, valid_lower_hex};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EnemyData {
    pub attribute: u8,
    pub hp: f64,
    pub attack: f64,
    pub defense: f64,
    pub speed: u8,
    pub skill1: u32,
    pub skill2: u32,
    pub gold: u32,
    pub objecttype: u8,
    pub animationeffect: i32,
}

const MAX_ATTRIBUTE_ID: u8 = 3;
const MAX_SPEED_RANK: u8 = 32;
impl EnemyData {
    pub(super) fn skill_mapping(&self) -> SkillMapping {
        SkillMapping::from_slots(self.skill1, self.skill2)
    }

    pub fn battle_stats(&self, id: u32) -> Result<game_logic::model::PartyCharacterStatus, String> {
        use game_logic::model::{PartyCharacterStatus, SpeedRank};

        self.validate()?;
        // Enemy JSON stats are rounded to battle f32 at the input boundary.
        Ok(PartyCharacterStatus {
            id,
            max_hp: self.hp as f32,
            attack: self.attack as f32,
            defense: self.defense as f32,
            speed: SpeedRank::try_from(u32::from(self.speed)).map_err(|error| error.to_string())?,
        })
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.skill1 != 0 && self.skill1 == self.skill2 {
            return Err("duplicate enemy SkillID".into());
        }
        if self.objecttype > 2
            || self.attribute > MAX_ATTRIBUTE_ID
            || self.speed > MAX_SPEED_RANK
            || [self.hp, self.attack, self.defense]
                .iter()
                .any(|value| *value < 0.0 || !(*value as f32).is_finite())
            || [self.skill1, self.skill2].contains(&u32::MAX)
        {
            return Err("invalid enemy status".into());
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CharacterSkills {
    pub character_skills: BTreeMap<String, SkillMapping>,
}

pub use game_logic::master_source::loadout::{CharacterLoadout, SkillMapping};

/// Lossless snapshot wire value, not a rounded JSON floating-point number.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct F32Bits(u32);

impl F32Bits {
    pub fn new(value: f32) -> Result<Self, String> {
        if !value.is_finite() {
            return Err("non-finite snapshot value".into());
        }
        Ok(Self(value.to_bits()))
    }
    pub fn value(self) -> f32 {
        f32::from_bits(self.0)
    }
}
impl Serialize for F32Bits {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&format!("{:08x}", self.0))
    }
}
impl<'de> Deserialize<'de> for F32Bits {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        if !valid_lower_hex(&text, 8) {
            return Err(serde::de::Error::custom("invalid f32_bits"));
        }
        let bits = u32::from_str_radix(&text, 16).map_err(serde::de::Error::custom)?;
        Self::new(f32::from_bits(bits)).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct U64Decimal(pub u64);
impl Serialize for U64Decimal {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0.to_string())
    }
}
impl<'de> Deserialize<'de> for U64Decimal {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        let value = text.parse::<u64>().map_err(serde::de::Error::custom)?;
        if !canonical_unsigned_spelling(&text) {
            return Err(serde::de::Error::custom("non-canonical u64"));
        }
        Ok(Self(value))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Reward {
    pub item_id: u32,
    pub count: u64,
}

pub const MAX_OFFLINE_AMOUNT: u64 = crate::serialization::value::MAX_SAFE_INTEGER;
pub(super) const MAX_DROP_SLOTS: usize = 4;

pub use game_logic::master_source::item::OfflineItem;
