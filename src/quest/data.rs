//! Confirmed wire contracts; file locations and production records are supplied by the caller.
use crate::serialization::{json::canonical_unsigned_spelling, valid_lower_hex};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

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

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SkillMapping {
    #[serde(with = "skill_slot")]
    pub skill1_id: Option<u32>,
    #[serde(with = "skill_slot")]
    pub skill2_id: Option<u32>,
}

mod skill_slot {
    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        input: D,
    ) -> Result<Option<u32>, D::Error> {
        let id = u32::deserialize(input)?;
        Ok((id != 0).then_some(id))
    }

    pub(super) fn serialize<S: Serializer>(id: &Option<u32>, output: S) -> Result<S::Ok, S::Error> {
        output.serialize_u32(id.unwrap_or(0))
    }
}

impl SkillMapping {
    fn from_slots(skill1: u32, skill2: u32) -> Self {
        Self {
            skill1_id: (skill1 != 0).then_some(skill1),
            skill2_id: (skill2 != 0).then_some(skill2),
        }
    }

    pub(super) fn initial_battle_slots(
        &self,
    ) -> (
        game_logic::model::SkillBattleState,
        Option<game_logic::model::SkillBattleState>,
    ) {
        let slot = |skill_id| game_logic::model::SkillBattleState {
            skill_id,
            activation_count: 0,
        };
        (slot(self.skill1_id.unwrap_or(0)), self.skill2_id.map(slot))
    }

    pub fn validate(&self, skills: &BTreeSet<u32>) -> Result<(), String> {
        if self.skill1_id.is_some() && self.skill1_id == self.skill2_id {
            return Err("duplicate owned SkillID".into());
        }
        let ids: Vec<_> = [self.skill1_id, self.skill2_id]
            .into_iter()
            .flatten()
            .collect();
        if ids
            .iter()
            .any(|id| *id == 0 || *id == u32::MAX || !skills.contains(id))
        {
            return Err("invalid or unresolved owned Skill".into());
        }
        Ok(())
    }
    pub fn gauge_limit(&self) -> u16 {
        // Each owned Skill slot contributes 100 gauge points.
        100 * (u16::from(self.skill1_id.is_some()) + u16::from(self.skill2_id.is_some()))
    }
    pub fn select(&self, gauge: u16, eligible: impl Fn(u32) -> bool) -> Option<u32> {
        if gauge < 100 {
            return None;
        }
        if (self.skill1_id.is_none() || gauge >= 200)
            && let Some(id) = self.skill2_id.filter(|id| eligible(*id))
        {
            return Some(id);
        }
        self.skill1_id.filter(|id| eligible(*id))
    }
}

/// Original CSV slots remain distinct even when Skill1 is not owned.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CharacterLoadout {
    pub skill: u32,
    pub uf: u32,
    pub tactics1: u32,
    pub tactics2: u32,
    pub characteristic: u32,
    pub knight_skill: u32,
    pub support_skill: u32,
}

impl CharacterLoadout {
    pub fn has_duplicate_skills(&self) -> bool {
        self.skill != 0 && self.skill == self.uf
    }

    pub fn skill_ids(&self) -> Vec<u32> {
        [self.skill, self.uf]
            .into_iter()
            .filter(|id| *id != 0)
            .collect()
    }

    pub fn tactics_ids(&self) -> Vec<u32> {
        [self.tactics1, self.tactics2]
            .into_iter()
            .filter(|id| *id != 0)
            .collect()
    }

    pub fn validate(&self, skills: &BTreeSet<u32>, tactics: &BTreeSet<u32>) -> Result<(), String> {
        if self.has_duplicate_skills() {
            return Err("duplicate owned SkillID".into());
        }
        let ids = self.skill_ids();
        if ids.iter().any(|id| *id == u32::MAX || !skills.contains(id)) {
            return Err("invalid or unresolved owned Skill".into());
        }
        if self.tactics_ids().iter().any(|id| !tactics.contains(id)) {
            return Err("unresolved owned Tactics".into());
        }
        // The three unused source columns are retained without inferred Ability mappings.
        Ok(())
    }

    pub fn quest_mapping(&self) -> Result<SkillMapping, String> {
        if self.has_duplicate_skills() || [self.skill, self.uf].contains(&u32::MAX) {
            return Err("invalid owned Skill slots".into());
        }
        Ok(SkillMapping::from_slots(self.skill, self.uf))
    }
}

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
pub struct RewardCatalog {
    pub quest_rewards: BTreeMap<String, Vec<Reward>>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Reward {
    pub item_id: u32,
    pub count: u64,
}

pub const MAX_OFFLINE_AMOUNT: u64 = crate::serialization::value::MAX_SAFE_INTEGER;
pub(super) const MAX_DROP_SLOTS: usize = 4;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OfflineItem {
    pub name: String,
    pub description: String,
}

impl RewardCatalog {
    pub fn validate(&self, quests: &BTreeSet<u32>, items: &BTreeSet<u32>) -> Result<(), String> {
        for (key, rewards) in &self.quest_rewards {
            if !quests.contains(&crate::serialization::json::canonical_u32(key)?) {
                return Err("unknown QuestID in rewards".into());
            }
            for reward in rewards {
                if reward.item_id == 0
                    || !(1..=MAX_OFFLINE_AMOUNT).contains(&reward.count)
                    || !items.contains(&reward.item_id)
                {
                    return Err("invalid offline reward".into());
                }
            }
        }
        Ok(())
    }
}
pub(crate) fn present_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}
