use super::SkillSource;
use crate::assets::skill_code::{AttackRange, MainEffect};
use game_logic::{
    composite_skill::SkillEffectComponent,
    model::{
        SkillDamageValueType, SkillEffectID, SkillMasterData, SkillMasterDataEffectData,
        SkillRandomAttackData, SkillTargetRange, SkillTargetSide,
    },
};

impl SkillSource {
    /// Converts the attack main component. Ordered additional effects are resolved separately.
    pub fn quest_attack_component(
        &self,
        activation_correction: f32,
    ) -> Result<SkillEffectComponent, String> {
        let values = self.battle_values()?;
        let MainEffect::Attack(attack) = values.main else {
            return Err("Skill main effect does not generate an attack".into());
        };
        let (target_range, random_hit_range) = match attack.range {
            AttackRange::AllEnemies => (SkillTargetRange::All, None),
            AttackRange::OneEnemy => (SkillTargetRange::Single, None),
            AttackRange::Horizontal => (SkillTargetRange::HorizontalRow, None),
            AttackRange::Vertical | AttackRange::VerticalTriple => {
                (SkillTargetRange::VerticalColumn, None)
            }
            AttackRange::Cross => (SkillTargetRange::CrossShape, None),
            AttackRange::DiagonalCross => (SkillTargetRange::XShape, None),
            AttackRange::Random { minimum, maximum } => (
                SkillTargetRange::Random,
                Some((u32::from(minimum), u32::from(maximum))),
            ),
        };
        let effect = SkillMasterData {
            id: self.id,
            name: self.name.clone(),
            description: self.description.clone(),
            effect_id: SkillEffectID::Attack,
            activation_rate: activation_correction,
            correction_value: values.main_value.ok_or("Missing attack magnitude")?,
            target_range,
            target_side: SkillTargetSide::Enemy,
            max_activation_count: u32::MAX,
            damage_value_type: if attack.fixed_damage {
                SkillDamageValueType::Fixed
            } else {
                SkillDamageValueType::Rate
            },
            effect_data: random_hit_range.map(|(minimum, _)| {
                SkillMasterDataEffectData::RandomAttack(SkillRandomAttackData {
                    hit_count: minimum,
                })
            }),
            ..SkillMasterData::default()
        };
        game_logic::skill::validate(&effect).map_err(|error| error.to_string())?;
        Ok(SkillEffectComponent {
            code: self.main_effect.clone(),
            level: self.main_effect_level.map(u32::from),
            effect,
            random_hit_range,
        })
    }
}
