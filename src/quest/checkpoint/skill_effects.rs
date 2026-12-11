use super::{PlacedCombatant, RestoredWave, skill_targets::primary_candidate};
use crate::assets::{
    master_source::{AdditionalEffect, QuestMainComponent},
    skill_code::Stats,
};
use crate::quest::runtime::{healing, order, queue::Side};
use game_logic::{
    Error,
    model::{
        BuffDebuffEffectState, SkillEffectID, SkillMasterDataEffectData as Data, SkillStatTarget,
        SkillTargetConditionID, SkillTargetRange, SkillTargetSide, StatusAbnormalityID,
    },
    status_abnormality,
};

fn stat_correction(
    mut state: BuffDebuffEffectState,
    stat: SkillStatTarget,
    effect: SkillEffectID,
    bonus: f32,
) -> Result<BuffDebuffEffectState, Error> {
    let (attack, defense) = match effect {
        SkillEffectID::Buff => (&mut state.attack_buff, &mut state.defense_buff),
        SkillEffectID::Debuff => (&mut state.attack_debuff, &mut state.defense_debuff),
        _ => return Err(Error::InvalidValue("Quest stat Skill effect")),
    };
    if !bonus.is_finite() || bonus < 0.0 || stat == SkillStatTarget::None {
        return Err(Error::InvalidValue("Quest stat Skill magnitude or target"));
    }
    // New correction = existing correction + (authored magnitude × Skill power).
    if matches!(
        stat,
        SkillStatTarget::Attack | SkillStatTarget::AttackDefense
    ) {
        *attack += bonus;
    }
    if matches!(
        stat,
        SkillStatTarget::Defense | SkillStatTarget::AttackDefense
    ) {
        *defense += bonus;
    }
    if !attack.is_finite() || !defense.is_finite() {
        return Err(Error::ArithmeticOverflow);
    }
    Ok(state)
}

impl RestoredWave {
    pub fn apply_primary_stat(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        skill_power: f32,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::StatCorrection(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest stat Skill"));
        };
        if !matches!(
            skill.target_range,
            SkillTargetRange::Single | SkillTargetRange::All
        ) || skill.target_condition.condition_id != SkillTargetConditionID::None
        {
            return Err(Error::InvalidValue("Quest stat Skill target selection"));
        }
        let (friends, enemies) = self.roster.sides_mut(side);
        if !friends.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let targets = if skill.target_side == SkillTargetSide::Enemy {
            enemies
        } else {
            friends
        };
        let mut candidates: Vec<_> = targets
            .iter_mut()
            .filter(|target| primary_candidate(main, caster, target))
            .collect();
        candidates.sort_by_key(|target| target.first_occupied_slot());
        let mut next_random = self.controls.random.clone();
        if skill.target_range == SkillTargetRange::Single {
            game_logic::pseudorandom::shuffle(&mut candidates, &mut next_random);
            candidates.truncate(1);
        }
        let bonus = skill.correction_value * skill_power;
        let changes = candidates
            .into_iter()
            .map(|target| {
                let state = stat_correction(
                    target.battle.actor.buff_debuff_effect.clone(),
                    data.stat_target,
                    skill.effect_id,
                    bonus,
                )?;
                Ok((target, state))
            })
            .collect::<Result<Vec<_>, Error>>()?;
        self.controls.random = next_random;
        Ok(changes
            .into_iter()
            .map(|(target, state)| {
                target.battle.actor.buff_debuff_effect = state;
                status_abnormality::update_buff_state(&mut target.battle.actor);
                target.instance_id
            })
            .collect())
    }

    /// Resolves one status Skill in occupied-slot order. The caller checks resistance
    /// through the same Ability path as other status applications.
    pub fn apply_primary_status(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut resists: impl FnMut(u32, StatusAbnormalityID, &mut game_logic::pseudorandom::Random) -> bool,
    ) -> Result<Vec<u32>, Error> {
        self.apply_primary_status_to_actors(caster, side, main, false, |target, status, random| {
            resists(target.instance_id, status, random)
        })
    }

    pub(super) fn apply_primary_status_to_actors(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        enhanced_poison: bool,
        mut resists: impl FnMut(
            &mut PlacedCombatant,
            StatusAbnormalityID,
            &mut game_logic::pseudorandom::Random,
        ) -> bool,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::StatusAbnormality(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest status Skill"));
        };
        if skill.target_side != SkillTargetSide::Enemy
            || skill.target_range != SkillTargetRange::All
        {
            return Err(Error::InvalidValue("Quest status Skill range"));
        }
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &mut self.roster.allies),
        };
        if !friends.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let mut candidates: Vec<_> = enemies
            .iter_mut()
            .filter(|target| primary_candidate(main, caster, target))
            .collect();
        candidates.sort_by_key(|target| target.first_occupied_slot());
        let mut applied = Vec::new();
        for target in candidates {
            let status = data.status_abnormality_id;
            if !self.controls.random.probability(data.application_rate)
                || resists(target, status, &mut self.controls.random)
                || target
                    .battle
                    .has_special(super::combatant_state::SpecialCode::StatusImmunity)
            {
                continue;
            }
            game_logic::status_abnormality::apply_with_poison(
                &mut target.battle.actor,
                status,
                enhanced_poison,
            );
            if status == StatusAbnormalityID::Coma {
                super::wave_actions::clear_incapacitated_actions(
                    &mut self.queues,
                    &mut self.reserved_skills,
                    &mut self.controls.panels,
                    target.instance_id,
                    &mut self.controls.random,
                )?;
                target.battle.timing.enabled = false;
            }
            applied.push(target.instance_id);
        }
        Ok(applied)
    }

    /// Applies a normal recovery Skill and returns the healed instance IDs in effect order.
    pub fn apply_primary_recovery(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        skill_power: f32,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::Heal(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest recovery Skill"));
        };
        if data.can_heal_incapacitated || skill.target_side != SkillTargetSide::Ally {
            return Err(Error::InvalidValue("Quest normal recovery Skill"));
        }
        // Recovery = target maximum HP × (authored recovery rate × Skill power).
        let rate = data.heal_rate * skill_power;
        if !rate.is_finite() || rate < 0.0 {
            return Err(Error::InvalidValue("Quest recovery rate"));
        }
        let targets = self.roster.combatants_mut(side);
        if !targets.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let mut candidates: Vec<_> = targets
            .iter()
            .enumerate()
            .filter(|(_, target)| primary_candidate(main, caster, target))
            .map(|(index, target)| (index, target.first_occupied_slot()))
            .collect();
        candidates.sort_by_key(|(_, slot)| *slot);
        let mut next_random = self.controls.random.clone();
        if skill.target_range == SkillTargetRange::Single {
            let positions: Vec<_> = candidates
                .iter()
                .map(|&(index, slot)| (slot, targets[index].battle.actor.hp.clone()))
                .collect();
            let selected = healing::most_damaged(&positions, &mut next_random)?;
            candidates = selected
                .map(|index| vec![candidates[index]])
                .unwrap_or_default();
        } else if skill.target_range != SkillTargetRange::All {
            return Err(Error::InvalidValue("Quest recovery range"));
        }
        let changes = candidates
            .into_iter()
            .map(|(index, _)| {
                let mut hp = targets[index].battle.actor.hp.clone();
                let amount = hp.max_hp * rate;
                healing::heal(&mut hp, amount)?;
                Ok((index, hp))
            })
            .collect::<Result<Vec<_>, Error>>()?;
        self.controls.random = next_random;
        Ok(changes
            .into_iter()
            .map(|(index, hp)| {
                targets[index].battle.actor.hp = hp;
                targets[index].instance_id
            })
            .collect())
    }

    /// Applies one effect in CSV order after the main effect finishes.
    pub fn apply_post_skill_effect(
        &mut self,
        caster: u32,
        side: Side,
        effect: &AdditionalEffect,
        skill_power: f32,
    ) -> Result<(), Error> {
        use AdditionalEffect::*;
        if !skill_power.is_finite() || skill_power < 0.0 {
            return Err(Error::InvalidValue("Quest Skill power multiplier"));
        }
        let living = self
            .roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .count();
        let (friends, enemies) = self.roster.sides_mut(side);
        let source = friends
            .iter_mut()
            .find(|placed| placed.instance_id == caster)
            .ok_or(Error::InvalidFormation)?;
        match *effect {
            DoubleDamagePerHit { .. } => {
                return Err(Error::InvalidValue("double damage must be applied per hit"));
            }
            IgnoreDefense | EnhancePoison => {}
            HitStatus { .. } => {
                return Err(Error::InvalidValue(
                    "Quest HIT status requires confirmed attack hits",
                ));
            }
            SelfDamage if source.battle.actor.hp.current_hp > 0.0 => {
                let hp = &mut source.battle.actor.hp;
                hp.current_hp = 1.0_f32.min(hp.max_hp);
            }
            SelfBuff { stat, magnitude } if source.battle.actor.hp.current_hp > 0.0 => {
                let actor = &mut source.battle.actor;
                let stat = match stat {
                    Stats::Attack => SkillStatTarget::Attack,
                    Stats::Defense => SkillStatTarget::Defense,
                    Stats::AttackAndDefense => SkillStatTarget::AttackDefense,
                };
                actor.buff_debuff_effect = stat_correction(
                    actor.buff_debuff_effect.clone(),
                    stat,
                    SkillEffectID::Buff,
                    magnitude * skill_power,
                )?;
                status_abnormality::update_buff_state(actor);
            }
            HealSelf { max_hp_rate } if source.battle.actor.hp.current_hp > 0.0 => {
                let hp = &mut source.battle.actor.hp;
                // Recovery = maximum HP × (source recovery rate × Skill power).
                healing::heal(hp, hp.max_hp * (max_hp_rate * skill_power))?;
            }
            CancelEnemyBuff => {
                for target in enemies
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                {
                    let actor = &mut target.battle.actor;
                    actor.buff_debuff_effect.attack_buff = 0.0;
                    actor.buff_debuff_effect.defense_buff = 0.0;
                    status_abnormality::update_buff_state(actor);
                    target.battle.remove_special_buffs();
                }
            }
            CancelFriendDebuff => {
                for target in friends
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                {
                    let actor = &mut target.battle.actor;
                    actor.buff_debuff_effect.attack_debuff = 0.0;
                    actor.buff_debuff_effect.defense_debuff = 0.0;
                    status_abnormality::update_buff_state(actor);
                }
            }
            CancelFriendAbnormality => {
                let mut targets: Vec<_> = friends
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                    .collect();
                targets.sort_by_key(|placed| placed.formation_slot);
                for target in targets {
                    let battle = &mut target.battle;
                    if status_abnormality::contains(&battle.actor, StatusAbnormalityID::Coma) {
                        let wait = order::rewait(
                            battle.timing.speed_current,
                            living,
                            battle.actor.attack,
                            &mut self.controls.random,
                        )?;
                        battle.timing.set(wait)?;
                        battle.timing.enabled = true;
                    }
                    battle.actor.status_abnormalities.clear();
                }
            }
            SelfBuff { .. } | HealSelf { .. } | SelfDamage => {}
        }
        Ok(())
    }
}
