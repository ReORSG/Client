use super::SkillSource;
use crate::assets::skill_code::{MainEffect, StatTarget, Stats, StatusCode, Weapon};
use game_logic::{
    composite_skill::SkillEffectComponent,
    model::{
        CharacterAttribute, SkillEffectID, SkillHealData, SkillMasterData,
        SkillMasterDataEffectData, SkillStatCorrectionData, SkillStatTarget,
        SkillStatusAbnormalityData, SkillTargetRange, SkillTargetSide, StatusAbnormalityID,
    },
};

pub struct QuestMainComponent {
    pub component: SkillEffectComponent,
    pub target_attribute: Option<CharacterAttribute>,
}

impl QuestMainComponent {
    pub fn matches_attribute(&self, attribute: CharacterAttribute) -> bool {
        self.target_attribute
            .is_none_or(|required| required == attribute)
    }
}

pub(crate) fn attribute(weapon: Weapon) -> CharacterAttribute {
    match weapon {
        Weapon::Slash => CharacterAttribute::Slash,
        Weapon::Pierce => CharacterAttribute::Pierce,
        Weapon::Strike => CharacterAttribute::Strike,
        Weapon::Ranged => CharacterAttribute::Ranged,
    }
}

impl SkillSource {
    pub fn quest_main_component(
        &self,
        activation_correction: f32,
    ) -> Result<QuestMainComponent, String> {
        use SkillMasterDataEffectData as Data;
        use SkillTargetRange::{All, Single};
        use SkillTargetSide::{Ally, Enemy, SelfTarget};

        let values = self.battle_values()?;
        let mut target_attribute = None;
        let (effect_id, range, side, count, data) = match values.main {
            MainEffect::Attack(_) => {
                return Ok(QuestMainComponent {
                    component: self.quest_attack_component(activation_correction)?,
                    target_attribute: None,
                });
            }
            MainEffect::Status(code) => {
                let status = match code {
                    StatusCode::Blind => StatusAbnormalityID::Blindness,
                    StatusCode::DisableAreaAttack => StatusAbnormalityID::RangeAttackDisabled,
                    StatusCode::Poison => StatusAbnormalityID::Poison,
                    StatusCode::Silence => StatusAbnormalityID::Silence,
                    StatusCode::Sleep => StatusAbnormalityID::Coma,
                };
                let data = Data::StatusAbnormality(SkillStatusAbnormalityData {
                    status_abnormality_id: status,
                    application_rate: values
                        .status_probability
                        .ok_or("Missing status probability")?,
                });
                (SkillEffectID::StatusAbnormality, All, Enemy, u32::MAX, data)
            }
            MainEffect::Stat(code) => {
                let (range, side) = match code.target {
                    StatTarget::SelfOnly => (Single, SelfTarget),
                    StatTarget::AllFriends => (All, Ally),
                    StatTarget::AllEnemies => (All, Enemy),
                    StatTarget::OneEnemy => (Single, Enemy),
                    StatTarget::FriendWeapon(weapon) => {
                        target_attribute = Some(attribute(weapon));
                        (All, Ally)
                    }
                    StatTarget::EnemyWeapon(weapon) => {
                        target_attribute = Some(attribute(weapon));
                        (All, Enemy)
                    }
                };
                let stat_target = match code.stats {
                    Stats::Attack => SkillStatTarget::Attack,
                    Stats::Defense => SkillStatTarget::Defense,
                    Stats::AttackAndDefense => SkillStatTarget::AttackDefense,
                };
                let effect = if code.increase {
                    SkillEffectID::Buff
                } else {
                    SkillEffectID::Debuff
                };
                (
                    effect,
                    range,
                    side,
                    1,
                    Data::StatCorrection(SkillStatCorrectionData { stat_target }),
                )
            }
            MainEffect::HealAllFriends
            | MainEffect::HealMostDamagedFriend
            | MainEffect::ReviveFriend => {
                let range = if values.main == MainEffect::HealAllFriends {
                    All
                } else {
                    Single
                };
                let data = Data::Heal(SkillHealData {
                    can_heal_incapacitated: values.main == MainEffect::ReviveFriend,
                    heal_rate: values.main_value.ok_or("Missing recovery rate")?,
                });
                (SkillEffectID::Heal, range, Ally, u32::MAX, data)
            }
            _ => return Err("Quest Skill requires a dedicated effect implementation".into()),
        };
        let effect = SkillMasterData {
            id: self.id,
            name: self.name.clone(),
            description: self.description.clone(),
            effect_id,
            activation_rate: activation_correction,
            correction_value: values.main_value.unwrap_or(0.0),
            target_range: range,
            target_side: side,
            max_activation_count: count,
            effect_data: Some(data),
            ..SkillMasterData::default()
        };
        game_logic::skill::validate(&effect).map_err(|error| error.to_string())?;
        Ok(QuestMainComponent {
            component: SkillEffectComponent {
                code: self.main_effect.clone(),
                level: self.main_effect_level.map(u32::from),
                effect,
                random_hit_range: None,
            },
            target_attribute,
        })
    }
}
