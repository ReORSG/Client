use super::{RestoredWave, skill_targets::primary_candidate};
use crate::assets::master_source::QuestMainComponent;
use crate::quest::runtime::{order, queue::Side};
use game_logic::{
    Error,
    model::{SkillMasterDataEffectData, SkillTargetRange, SkillTargetSide},
    pseudorandom,
};

impl RestoredWave {
    /// The caller supplies revival eligibility for retired or otherwise unavailable instances.
    pub fn apply_primary_revival(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        skill_power: f32,
        mut can_revive: impl FnMut(u32) -> bool,
    ) -> Result<Option<u32>, Error> {
        let skill = &main.component.effect;
        let Some(SkillMasterDataEffectData::Heal(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest revival Skill"));
        };
        if !data.can_heal_incapacitated
            || skill.target_range != SkillTargetRange::Single
            || skill.target_side != SkillTargetSide::Ally
        {
            return Err(Error::InvalidValue("Quest revival Skill target"));
        }
        // Adjusted revival rate = authored rate × Skill power.
        let rate = data.heal_rate * skill_power;
        if !rate.is_finite() || rate <= 0.0 {
            return Ok(None);
        }
        let roster = self.roster.combatants(side);
        if !roster.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let mut candidates: Vec<_> = roster
            .iter()
            .filter(|target| {
                primary_candidate(main, caster, target)
                    && !self.is_retired(target.instance_id)
                    && can_revive(target.instance_id)
            })
            .map(|target| (target.first_occupied_slot(), target.instance_id))
            .collect();
        candidates.sort_by_key(|&(slot, _)| slot);
        let original_random = self.controls.random.clone();
        pseudorandom::shuffle(&mut candidates, &mut self.controls.random);
        let Some(&(_, instance_id)) = candidates.first() else {
            return Ok(None);
        };
        match self.revive_target(instance_id, side, rate) {
            Ok(true) => Ok(Some(instance_id)),
            result => {
                self.controls.random = original_random;
                result.map(|_| None)
            }
        }
    }

    /// Restores a target already selected by the Skill's revival rules.
    pub fn revive_target(
        &mut self,
        instance_id: u32,
        side: Side,
        rate: f32,
    ) -> Result<bool, Error> {
        if !rate.is_finite() || rate <= 0.0 || self.is_retired(instance_id) {
            return Ok(false);
        }
        let living = self
            .roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .count();
        let target = self
            .roster
            .find_mut(side, instance_id)
            .ok_or(Error::InvalidFormation)?;
        let battle = &mut target.battle;
        let hp = &mut battle.actor.hp;
        if hp.current_hp != 0.0 || !hp.max_hp.is_finite() || hp.max_hp <= 0.0 {
            return Ok(false);
        }
        let mut next_random = self.controls.random.clone();
        let wait = order::rewait(
            battle.timing.speed_base,
            living + 1,
            battle.actor.attack,
            &mut next_random,
        )?;
        let mut timing = battle.timing.clone();
        timing.speed_current = timing.speed_base;
        timing.set(wait)?;
        timing.enabled = true;
        super::wave_actions::clear_incapacitated_actions(
            &mut self.queues,
            &mut self.reserved_skills,
            &mut self.controls.panels,
            instance_id,
            &mut next_random,
        )?;
        // Revival HP = min(maximum HP, max(1, trunc(maximum HP × adjusted rate))).
        hp.current_hp = (hp.max_hp * rate).trunc().max(1.0).min(hp.max_hp);
        battle.actor.status_abnormalities.clear();
        battle.temporary_skills.clear();
        battle.next_normal_attack.clear();
        battle.timing = timing;
        self.controls.random = next_random;
        Ok(true)
    }
}
