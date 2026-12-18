use super::SkillSource;
use crate::assets::skill_code::{AttackRange, MainEffect, Stats, SubEffect};

const ATTACK_RATE: [f32; 8] = [1.25, 1.5, 1.85, 2.2, 2.65, 3.1, 3.65, 4.2];
const RANDOM_HIT_RATE: [f32; 8] = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1.0, 1.15];
const FIXED_DAMAGE: [f32; 8] = [
    1500.0, 2000.0, 2500.0, 3000.0, 3500.0, 4000.0, 4500.0, 5000.0,
];
const STAT_CORRECTION: [f32; 8] = [0.15, 0.30, 0.50, 0.75, 1.00, 1.30, 1.65, 2.05];
const RECOVERY_RATE: [f32; 8] = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1.0, 1.0];
const REVIVAL_RATE: [f32; 4] = [0.05, 0.25, 0.50, 0.75];
const STATUS_PROBABILITY: [f32; 5] = [0.20, 0.40, 0.60, 0.80, 0.99];
const DOUBLE_DAMAGE_PROBABILITY: [f32; 5] = [0.10, 0.20, 0.30, 0.40, 0.50];

#[derive(Debug, PartialEq)]
pub struct BattleValues {
    pub main: MainEffect,
    pub main_value: Option<f32>,
    pub status_probability: Option<f32>,
    pub sub_effects: Vec<AdditionalEffect>,
}

#[derive(Debug, PartialEq)]
pub enum AdditionalEffect {
    DoubleDamagePerHit { probability: f32 },
    CancelEnemyBuff,
    CancelFriendAbnormality,
    CancelFriendDebuff,
    SelfBuff { stat: Stats, magnitude: f32 },
    HealSelf { max_hp_rate: f32 },
    IgnoreDefense,
    HitStatus { probability: Option<f32> },
    SelfDamage,
    EnhancePoison,
}

fn level_index(level: Option<u8>) -> usize {
    usize::from(level.expect("validated required level") - 1)
}

impl SkillSource {
    pub fn battle_values(&self) -> Result<BattleValues, String> {
        self.validate()?;
        let main = MainEffect::parse(&self.main_effect).ok_or("Invalid Skill main effect")?;
        let main_value = main.requires_level().then(|| {
            let level = level_index(self.main_effect_level);
            match main {
                MainEffect::Attack(attack) if attack.fixed_damage => FIXED_DAMAGE[level],
                MainEffect::Attack(attack)
                    if matches!(attack.range, AttackRange::Random { .. }) =>
                {
                    RANDOM_HIT_RATE[level]
                }
                MainEffect::Attack(_) => ATTACK_RATE[level],
                MainEffect::Stat(_) | MainEffect::MaxHp => STAT_CORRECTION[level],
                MainEffect::HealAllFriends | MainEffect::HealMostDamagedFriend => {
                    RECOVERY_RATE[level]
                }
                MainEffect::ReviveFriend => REVIVAL_RATE[level],
                // Next normal attack bonus = 0.35 × (source level - 1).
                MainEffect::NextNormalAttackDamage | MainEffect::NormalAttackDamage => {
                    0.35 * level as f32
                }
                _ => unreachable!("validated effect without a magnitude"),
            }
        });
        let status_probability = main
            .requires_probability()
            .then(|| STATUS_PROBABILITY[level_index(self.probability_level)]);
        let sub_effects = self
            .sub_effects
            .iter()
            .map(|code| {
                let effect = SubEffect::parse(code).ok_or("Invalid Skill sub effect")?;
                Ok::<_, String>(match effect {
                    SubEffect::DoubleDamage => AdditionalEffect::DoubleDamagePerHit {
                        probability: DOUBLE_DAMAGE_PROBABILITY[level_index(self.probability_level)],
                    },
                    SubEffect::SelfBuff(stat) => AdditionalEffect::SelfBuff {
                        stat,
                        magnitude: STAT_CORRECTION[level_index(self.sub_effect_level)],
                    },
                    SubEffect::HealSelf => AdditionalEffect::HealSelf {
                        max_hp_rate: RECOVERY_RATE[level_index(self.sub_effect_level)],
                    },
                    SubEffect::CancelEnemyBuff => AdditionalEffect::CancelEnemyBuff,
                    SubEffect::CancelFriendAbnormality => AdditionalEffect::CancelFriendAbnormality,
                    SubEffect::CancelFriendDebuff => AdditionalEffect::CancelFriendDebuff,
                    SubEffect::IgnoreDefense => AdditionalEffect::IgnoreDefense,
                    SubEffect::RandomStatus => AdditionalEffect::HitStatus {
                        probability: Some(
                            STATUS_PROBABILITY[usize::from(
                                self.probability_level
                                    .ok_or("Missing hit status probability")?
                                    .saturating_sub(1),
                            )],
                        ),
                    },
                    SubEffect::GuaranteedStatus => {
                        AdditionalEffect::HitStatus { probability: None }
                    }
                    SubEffect::PoisonDamage => AdditionalEffect::EnhancePoison,
                    SubEffect::SelfDamage => AdditionalEffect::SelfDamage,
                })
            })
            .collect::<Result<_, _>>()?;
        Ok(BattleValues {
            main,
            main_value,
            status_probability,
            sub_effects,
        })
    }
}
