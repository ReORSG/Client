use super::combatant_state::{RestoredCombatant, SavedSpecialSkill, SpecialCode};
use super::{RestoredWave, SavedNextAttack, SavedTemporarySkill};
use crate::{
    assets::{master_source::SkillSource, skill_code::MainEffect},
    quest::{data::F32Bits, runtime::queue::Side},
};
use game_logic::{Error, model::AbilityEffectID};

impl RestoredCombatant {
    pub(super) fn has_special(&self, code: SpecialCode) -> bool {
        self.special_skills.iter().any(|state| state.code == code)
    }

    pub(super) fn hit_damage(&mut self, damage: f32) -> (f32, u32) {
        let old = self.special_skills.len();
        self.special_skills
            .retain(|state| state.code != SpecialCode::DamageNullification);
        if old != self.special_skills.len() {
            (
                0.0,
                crate::quest::hit_options::SUPPRESS_DAMAGE_NUMBER
                    | crate::quest::hit_options::DAMAGE_NULLIFIED,
            )
        } else {
            (damage, 0)
        }
    }

    pub(super) fn tick_special_skills(&mut self) {
        self.special_skills.retain_mut(|state| {
            state.remaining_turns -= 1;
            state.remaining_turns > 0
        });
        if !self.has_special(SpecialCode::NormalAttackDamage) {
            self.special_values.attack_bonus = 0.0;
        }
        if !self.has_special(SpecialCode::MaxHp) {
            self.reset_max_hp();
        }
    }

    fn reset_max_hp(&mut self) {
        self.special_values.max_hp_bonus = 0.0;
        self.actor.hp.max_hp = self.base_max_hp;
        self.actor.hp.current_hp = self.actor.hp.current_hp.min(self.base_max_hp);
    }

    pub(super) fn clear_special_skills(&mut self) {
        self.special_skills.clear();
        self.special_values.attack_bonus = 0.0;
        self.reset_max_hp();
    }

    pub(super) fn remove_special_buffs(&mut self) {
        self.special_skills.retain(|state| {
            !matches!(
                state.code,
                SpecialCode::NormalAttackDamage | SpecialCode::MaxHp
            )
        });
        self.special_values.attack_bonus = 0.0;
        self.reset_max_hp();
    }
}

impl RestoredWave {
    /// Applies a confirmed self-targeted special Skill without a probability roll.
    pub fn apply_primary_special(
        &mut self,
        caster: u32,
        side: Side,
        skill: &SkillSource,
        skill_power: f32,
    ) -> Result<bool, Error> {
        let values = skill
            .battle_values()
            .map_err(|_| Error::InvalidValue("Quest special Skill"))?;
        let target = self
            .roster
            .find_mut(side, caster)
            .ok_or(Error::InvalidFormation)?;
        let battle = &mut target.battle;
        if !std::iter::once(&battle.actor.skill_state)
            .chain(battle.actor.uf_skill_state.iter())
            .any(|slot| slot.skill_id == skill.id)
        {
            return Err(Error::InvalidValue("Quest special Skill is not equipped"));
        }
        if battle.actor.hp.current_hp == 0.0 {
            return Ok(false);
        }
        if let Some(code) = SpecialCode::from_main(values.main) {
            if battle.has_special(code) {
                return Ok(false);
            }
            let bonus = values.main_value.unwrap_or(0.0) * skill_power;
            if !bonus.is_finite() || bonus < 0.0 {
                return Err(Error::InvalidValue("Quest special Skill power"));
            }
            match code {
                SpecialCode::NormalAttackDamage => battle.special_values.attack_bonus = bonus,
                SpecialCode::MaxHp => {
                    let hp = &mut battle.actor.hp;
                    // Maximum = H × (1 + b); add only the increase to current HP.
                    let maximum = battle.base_max_hp * (1.0 + bonus);
                    if !maximum.is_finite() {
                        return Err(Error::ArithmeticOverflow);
                    }
                    hp.current_hp = (hp.current_hp + (maximum - battle.base_max_hp)).min(maximum);
                    hp.max_hp = maximum;
                    battle.special_values.max_hp_bonus = bonus;
                }
                _ => {}
            }
            battle.special_skills.push(SavedSpecialSkill {
                source_skill_id: skill.id,
                code,
                remaining_turns: code.duration(),
            });
            return Ok(true);
        }
        let effect_id = match values.main {
            MainEffect::Counter => AbilityEffectID::Counter,
            MainEffect::Taunt => AbilityEffectID::DrawAggro,
            MainEffect::FollowUpFriend => AbilityEffectID::Pursuit,
            MainEffect::NextNormalAttackDamage => {
                if !skill_power.is_finite() || !(0.5..=1.5).contains(&skill_power) {
                    return Err(Error::InvalidValue("Quest next attack Skill power"));
                }
                if battle
                    .next_normal_attack
                    .iter()
                    .any(|effect| effect.source_skill_id == skill.id)
                {
                    return Ok(false);
                }
                let bonus = values
                    .main_value
                    .ok_or(Error::InvalidValue("Quest next attack magnitude"))?;
                // Next normal attack multiplier = 1 + ((level - 1) × 0.35) × Skill power.
                let multiplier = F32Bits::new(1.0 + bonus * skill_power)
                    .map_err(|_| Error::ArithmeticOverflow)?;
                battle.next_normal_attack.push(SavedNextAttack {
                    source_skill_id: skill.id,
                    damage_multiplier: multiplier,
                });
                return Ok(true);
            }
            _ => return Err(Error::InvalidValue("Quest special Skill effect")),
        } as u32;
        if battle
            .temporary_skills
            .iter()
            .any(|effect| effect.ability_effect_id == effect_id)
        {
            return Ok(false);
        }
        battle.temporary_skills.push(SavedTemporarySkill {
            source_skill_id: skill.id,
            ability_effect_id: effect_id,
            remaining_turns: 10,
        });
        Ok(true)
    }
}
