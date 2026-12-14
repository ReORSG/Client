//! Published Ability classifications are validated separately from battle conversion.
use serde::Serialize;
use std::collections::BTreeMap;

const MAX_INTENSITY_LEVEL: u8 = 7;
const MAX_PROBABILITY_LEVEL: u8 = 5;
const EFFECTS: &[&str] = &[
    "SELF_BUFF_ATK",
    "SELF_BUFF_DEF",
    "SELF_BUFF_ATK_DEF",
    "SELF_BUFF_NORMAL_ATTACK_DAMAGE",
    "FRIEND_ONE_BUFF_ATK",
    "FRIEND_ONE_BUFF_DEF",
    "ALL_FRIEND_BUFF_ATK",
    "ALL_FRIEND_BUFF_DEF",
    "ENEMY_ONE_DEBUFF_ATK",
    "ENEMY_ONE_DEBUFF_DEF",
    "ALL_ENEMY_DEBUFF_ATK",
    "ALL_ENEMY_DEBUFF_DEF",
    "IGNORE_ENEMY_DEF",
    "ENEMY_ONE_DAMAGE_X2",
    "SELF_DAMAGE_X2",
    "SELF_BUFF_FLAT_SKILL_DAMAGE",
    "FOLLOW_UP_ATTACK",
    "PRIORITIZE_PINCH_ENEMY",
    "PRIORITIZE_DEF_DOWN_ENEMY",
    "IGNORE_ENEMY_TAUNT",
    "IGNORE_ENEMY_EVASION",
    "IGNORE_ENEMY_COUNTER",
    "SELF_EVADE",
    "SELF_COUNTER",
    "SELF_EVADE_COUNTER",
    "COVER_FRIEND",
    "SELF_TAKE_ALL_DAMAGE",
    "SELF_SURVIVE_HP1",
    "ENEMY_INFLICT_COMA",
    "ENEMY_INFLICT_POISON",
    "ENEMY_INFLICT_NO_AREA_ATTACK",
    "ENEMY_INFLICT_BLIND",
    "SELF_RESIST_SILENCE",
    "SELF_RESIST_NO_AREA_ATTACK",
    "SELF_RESIST_BLIND",
    "FRIEND_HEAL_HP",
    "SELF_HEAL_HP",
    "BUFF_QUEST_EPISODE_PT",
    "BUFF_QUEST_GOLD",
];
const CONDITIONS: &[&str] = &[
    "ALWAYS",
    "ON_SELF_PINCH",
    "ON_SELF_HP_FULL",
    "SCALE_WITH_ALLY_KO_COUNT",
    "ON_SELF_KO",
    "ON_ATTACK",
    "ON_ALLY_ATTACK",
    "ON_ENEMY_ATTACK",
    "ON_FRIEND_PINCH",
    "ON_INCOMING_DAMAGE",
    "ON_LETHAL_DAMAGE",
    "ON_STATUS_INFLICT_ATTEMPT",
    "PERIODIC",
    "ON_GUILD_CB",
    "ON_QUEST_REWARD",
];

#[derive(Serialize)]
pub struct AbilitySource {
    pub name: String,
    pub description: String,
    pub effect: String,
    pub condition: String,
    pub effect_level: u8,
    pub allowed_attributes: Vec<u8>,
}

/// Stage-derived values before the runtime selects an allowed effect and trigger.
#[derive(Debug, PartialEq)]
pub struct BattleValues {
    pub magnitude: Option<Magnitude>,
    pub probability_if_required: Option<f32>,
    pub max_activations: u32,
}

#[derive(Debug, PartialEq)]
pub enum Magnitude {
    StatCorrection(f32),
    AttackAndDefense { attack: f32, defense: f32 },
    NormalDamageMultiplier(f32),
    FixedSkillDamageMultiplier(f32),
    RecoveryRate(f32),
}

impl AbilitySource {
    pub fn battle_values(&self) -> Option<BattleValues> {
        if matches!(
            self.effect.as_str(),
            "BUFF_QUEST_GOLD" | "BUFF_QUEST_EPISODE_PT"
        ) {
            return None;
        }
        let level = f32::from(self.effect_level);
        let magnitude = (self.effect_level != 0)
            .then(|| self.magnitude(level))
            .flatten();
        Some(BattleValues {
            magnitude,
            // The shared stage yields 0.125 × level only for triggers that require a roll.
            probability_if_required: (self.effect_level != 0).then_some(0.125 * level),
            max_activations: if self.effect == "SELF_SURVIVE_HP1" {
                1
            } else {
                u32::MAX
            },
        })
    }

    fn magnitude(&self, level: f32) -> Option<Magnitude> {
        // Stat correction and recovery rate are level × 2.5%; dual stats each use half.
        let general = 0.025 * level;
        match self.effect.as_str() {
            "SELF_BUFF_ATK_DEF" => Some(Magnitude::AttackAndDefense {
                attack: 0.0125 * level,
                defense: 0.0125 * level,
            }),
            "SELF_BUFF_NORMAL_ATTACK_DAMAGE" => {
                Some(Magnitude::NormalDamageMultiplier(1.0 + general))
            }
            "SELF_BUFF_FLAT_SKILL_DAMAGE" => {
                Some(Magnitude::FixedSkillDamageMultiplier(1.0 + 0.5 * level))
            }
            "FRIEND_HEAL_HP" | "SELF_HEAL_HP" => Some(Magnitude::RecoveryRate(general)),
            effect if has_intensity(effect) => Some(Magnitude::StatCorrection(general)),
            _ => None,
        }
    }
}

pub(super) const HEADER: [&str; 7] = [
    "ID",
    "Name",
    "Description",
    "Effect",
    "Condition",
    "EffectLevel",
    "Attribute",
];

pub fn parse(text: &str) -> Result<BTreeMap<u32, AbilitySource>, String> {
    let mut result = BTreeMap::new();
    for [id, name, description, effect, condition, level, attribute] in
        crate::serialization::csv::records(text, HEADER)?
    {
        let id = crate::serialization::csv::integer(&id)?;
        if id == 0 || id == u32::MAX {
            return Err("invalid_ability: reserved ID".into());
        }
        let effect_level = crate::serialization::csv::integer(&level)?;
        if !EFFECTS.contains(&effect.as_str()) || !CONDITIONS.contains(&condition.as_str()) {
            return Err("invalid_ability: unknown classification".into());
        }
        if let Some(required) = match effect.as_str() {
            "COVER_FRIEND" => Some("ON_FRIEND_PINCH"),
            "SELF_TAKE_ALL_DAMAGE" => Some("ON_INCOMING_DAMAGE"),
            _ => None,
        } && (condition != required || !(1..=MAX_PROBABILITY_LEVEL).contains(&effect_level))
        {
            return Err(format!(
                "invalid_ability: ID={id}, Effect={effect}, Condition={condition}, EffectLevel={effect_level}; Cover requires {required} and level 1–{MAX_PROBABILITY_LEVEL}"
            ));
        }
        let max_level = if has_intensity(&effect) {
            MAX_INTENSITY_LEVEL
        } else {
            MAX_PROBABILITY_LEVEL
        };
        if matches!(
            effect.as_str(),
            "SELF_EVADE" | "SELF_COUNTER" | "SELF_EVADE_COUNTER"
        ) && (!(condition == "ON_ENEMY_ATTACK"
            || (effect == "SELF_COUNTER" && condition == "ON_SELF_KO"))
            || !(1..=MAX_PROBABILITY_LEVEL).contains(&effect_level))
        {
            return Err(format!(
                "invalid_ability: ID={id}, Effect={effect}, Condition={condition}, EffectLevel={effect_level}; reaction requires ON_ENEMY_ATTACK (or ON_SELF_KO for SELF_COUNTER) and level 1–{MAX_PROBABILITY_LEVEL}"
            ));
        }
        if effect_level > max_level {
            return Err("invalid_ability: level out of range".into());
        }
        if effect == "SELF_BUFF_FLAT_SKILL_DAMAGE" && (condition != "ALWAYS" || effect_level == 0) {
            return Err("invalid_ability: fixed Skill damage requires ALWAYS and level 1–7".into());
        }
        let allowed_attributes = match attribute.as_str() {
            "" => vec![0, 1, 2, 3],
            "0" => vec![0],
            "1" => vec![1],
            "2" => vec![2],
            "3" => vec![3],
            _ => return Err("invalid_ability: attribute".into()),
        };
        let value = AbilitySource {
            name,
            description,
            effect,
            condition,
            effect_level,
            allowed_attributes,
        };
        if result.insert(id, value).is_some() {
            return Err("invalid_ability: duplicate ID".into());
        }
    }
    if result.is_empty() {
        return Err("invalid_ability: empty CSV".into());
    }
    Ok(result)
}

fn has_intensity(effect: &str) -> bool {
    matches!(
        effect,
        "SELF_BUFF_ATK"
            | "SELF_BUFF_DEF"
            | "SELF_BUFF_ATK_DEF"
            | "SELF_BUFF_NORMAL_ATTACK_DAMAGE"
            | "FRIEND_ONE_BUFF_ATK"
            | "FRIEND_ONE_BUFF_DEF"
            | "ALL_FRIEND_BUFF_ATK"
            | "ALL_FRIEND_BUFF_DEF"
            | "ENEMY_ONE_DEBUFF_ATK"
            | "ENEMY_ONE_DEBUFF_DEF"
            | "ALL_ENEMY_DEBUFF_ATK"
            | "ALL_ENEMY_DEBUFF_DEF"
            | "SELF_BUFF_FLAT_SKILL_DAMAGE"
            | "FRIEND_HEAL_HP"
            | "SELF_HEAL_HP"
            | "BUFF_QUEST_EPISODE_PT"
            | "BUFF_QUEST_GOLD"
    )
}
