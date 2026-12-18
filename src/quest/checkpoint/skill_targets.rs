use super::{PlacedCombatant, RestoredWave, wave_actions::can_act};
use crate::assets::master_source::{AdditionalEffect, QuestMainComponent};
use crate::quest::runtime::queue::Side;
use game_logic::{
    Error,
    composite_skill::SkillEffectComponent,
    formation::{GRID_SIZE, Position},
    model::{
        SkillEffectID, SkillMasterDataEffectData as Data, SkillTargetRange, SkillTargetSide,
        StatusAbnormalityID,
    },
    pseudorandom::Random,
    status_abnormality,
};

pub(super) fn primary_candidate(
    main: &QuestMainComponent,
    caster: u32,
    target: &PlacedCombatant,
) -> bool {
    let actor = &target.battle.actor;
    let skill = &main.component.effect;
    if (skill.target_side == SkillTargetSide::SelfTarget && target.instance_id != caster)
        || !main.matches_attribute(actor.attribute)
    {
        return false;
    }
    match &skill.effect_data {
        Some(Data::Heal(data)) if data.can_heal_incapacitated => {
            data.heal_rate > 0.0 && actor.hp.current_hp == 0.0 && actor.hp.max_hp > 0.0
        }
        Some(Data::Heal(_)) => actor.hp.current_hp > 0.0 && actor.hp.current_hp < actor.hp.max_hp,
        Some(Data::StatusAbnormality(data)) => {
            actor.hp.current_hp > 0.0
                && (data.status_abnormality_id == StatusAbnormalityID::Coma
                    || !status_abnormality::contains(actor, data.status_abnormality_id))
        }
        _ => actor.hp.current_hp > 0.0,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkillTargetCell {
    pub position: Position,
    pub instance_id: u32,
}

pub struct AttackSkillTargets {
    cells: Vec<SkillTargetCell>,
    remaining_random: u32,
    next_fixed: usize,
    fixed_repeats: usize,
    fixed_random_target: Option<SkillTargetCell>,
}

impl AttackSkillTargets {
    pub(super) fn random_hits_remaining(&self) -> u32 {
        self.remaining_random
    }

    pub(super) fn fixed_group(&self, index: usize) -> u32 {
        if self.cells.is_empty() {
            0
        } else {
            (index / self.cells.len()) as u32
        }
    }

    /// Pull one target immediately before resolving its hit, keeping target and damage draws interleaved.
    pub fn next_target(&mut self, random: &mut Random) -> Option<SkillTargetCell> {
        if self.remaining_random > 0 {
            self.remaining_random -= 1;
            if let Some(target) = self.fixed_random_target {
                return Some(target);
            }
            let index = random.next_bounded(self.cells.len() as u32) as usize;
            return self.cells.get(index).copied();
        }
        if self.next_fixed >= self.cells.len() * self.fixed_repeats {
            return None;
        }
        let result = self.cells[self.next_fixed % self.cells.len()];
        self.next_fixed += 1;
        Some(result)
    }
}

fn best_axis(
    cells: &[SkillTargetCell],
    axis: impl Fn(Position) -> u8,
    preferred: Option<u8>,
) -> u8 {
    (0..GRID_SIZE)
        .max_by_key(|&index| {
            (
                cells
                    .iter()
                    .filter(|cell| axis(cell.position) == index)
                    .count(),
                preferred == Some(index),
                std::cmp::Reverse(index),
            )
        })
        .unwrap_or(0)
}

impl RestoredWave {
    /// Evaluates primary candidates without consuming target-selection PRNG.
    /// The caller supplies any action-specific board or revival restrictions.
    pub fn has_primary_skill_target(
        &self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut allowed: impl FnMut(u32) -> bool,
    ) -> bool {
        let (friends, enemies) = self.roster.sides(side);
        let skill = &main.component.effect;
        let targets = if skill.target_side == SkillTargetSide::Enemy {
            enemies
        } else {
            friends
        };
        targets.iter().any(|target| {
            primary_candidate(main, caster, target)
                && !self.is_retired(target.instance_id)
                && allowed(target.instance_id)
        })
    }

    /// Checks a frozen Skill against the current roster without choosing targets or drawing RNG.
    /// The caller supplies any action-specific restrictions on primary targets.
    pub fn can_activate_skill(
        &self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        allowed: impl FnMut(u32) -> bool,
        additional: &[AdditionalEffect],
    ) -> bool {
        let Some(source) = self.roster.find(side, caster) else {
            return false;
        };
        let actor = &source.battle.actor;
        let skill = &main.component.effect;
        if skill.id == 0
            || !can_act(actor)
            || status_abnormality::contains(actor, StatusAbnormalityID::Silence)
            || !std::iter::once(&actor.skill_state)
                .chain(actor.uf_skill_state.iter())
                .any(|slot| {
                    slot.skill_id == skill.id && slot.activation_count < skill.max_activation_count
                })
        {
            return false;
        }
        self.has_primary_skill_target(caster, side, main, allowed)
            || self.has_additional_skill_target(caster, side, additional)
    }

    pub(super) fn has_additional_skill_target(
        &self,
        caster: u32,
        side: Side,
        additional: &[AdditionalEffect],
    ) -> bool {
        use AdditionalEffect::*;
        let (friends, enemies) = self.roster.sides(side);
        let Some(actor) = friends
            .iter()
            .find(|placed| placed.instance_id == caster)
            .map(|placed| &placed.battle.actor)
        else {
            return false;
        };
        additional.iter().any(|effect| match effect {
            DoubleDamagePerHit { .. }
            | IgnoreDefense
            | HitStatus { .. }
            | SelfDamage
            | EnhancePoison => false,
            SelfBuff { magnitude, .. } => *magnitude > 0.0,
            HealSelf { .. } => actor.hp.current_hp < actor.hp.max_hp,
            CancelEnemyBuff => enemies.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0
                    && (actor.buff_debuff_effect.attack_buff > 0.0
                        || actor.buff_debuff_effect.defense_buff > 0.0)
            }),
            CancelFriendDebuff => friends.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0
                    && (actor.buff_debuff_effect.attack_debuff > 0.0
                        || actor.buff_debuff_effect.defense_debuff > 0.0)
            }),
            CancelFriendAbnormality => friends.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0 && !actor.status_abnormalities.is_empty()
            }),
        })
    }

    pub fn prepare_attack_skill_targets(
        &mut self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> Result<AttackSkillTargets, Error> {
        let mut targets = self.attack_skill_target_pool(caster, side, component)?;
        if !targets.cells.is_empty() && component.effect.target_range == SkillTargetRange::Random {
            let (_, max) = component
                .random_hit_range
                .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
            targets.remaining_random =
                weighted_hit_count(targets.remaining_random, max, &mut self.controls.random)?;
            if component.code == "RND_2_5_RAMP" {
                let index = self
                    .controls
                    .random
                    .next_bounded(targets.cells.len() as u32) as usize;
                targets.fixed_random_target = Some(targets.cells[index]);
            }
        }
        Ok(targets)
    }

    pub(super) fn has_attack_skill_target(
        &self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> bool {
        self.attack_skill_target_pool(caster, side, component)
            .is_ok_and(|targets| !targets.cells.is_empty())
    }

    fn attack_skill_target_pool(
        &self,
        caster: u32,
        side: Side,
        component: &SkillEffectComponent,
    ) -> Result<AttackSkillTargets, Error> {
        use SkillTargetRange as Range;
        if component.effect.effect_id != SkillEffectID::Attack {
            return Err(Error::InvalidValue("Quest attack Skill target plan"));
        }
        let (friends, enemies) = self.roster.sides(side);
        let caster_slot = friends
            .iter()
            .find(|actor| actor.instance_id == caster)
            .ok_or(Error::InvalidFormation)?
            .formation_slot;
        let caster_position = Position::new(caster_slot)?;
        let mut cells = Vec::new();
        let mut chest = None;
        for target in enemies.iter().filter(|target| {
            target.battle.actor.hp.current_hp > 0.0 && !self.is_retired(target.instance_id)
        }) {
            if side == Side::Ally && component.code.ends_with("_CHEST_BONUS") {
                let metadata = self
                    .metadata
                    .enemy(target.battle.actor.id)
                    .ok_or(Error::InvalidValue("Quest chest metadata"))?;
                if metadata.objecttype != 0 {
                    chest = Some(SkillTargetCell {
                        position: Position::new(target.formation_slot)?,
                        instance_id: target.instance_id,
                    });
                }
            }
            for &slot in &target.occupied_slots {
                cells.push(SkillTargetCell {
                    position: Position::new(slot)?,
                    instance_id: target.instance_id,
                });
            }
        }
        cells.sort_unstable_by_key(|cell| cell.position);
        let mut targets = AttackSkillTargets {
            cells,
            remaining_random: 0,
            next_fixed: 0,
            fixed_random_target: None,
            fixed_repeats: if component.code == "V_LINE_3" { 3 } else { 1 },
        };
        if targets.cells.is_empty() {
            return Ok(targets);
        }
        match component.effect.target_range {
            Range::Random => {
                let (min, max) = component
                    .random_hit_range
                    .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
                max.checked_sub(min)
                    .and_then(|value| value.checked_add(1))
                    .filter(|_| min > 0)
                    .ok_or(Error::InvalidValue("Quest random Skill hit count"))?;
                targets.remaining_random = min;
                targets.next_fixed = targets.cells.len();
            }
            Range::Single => {
                if let Some(chest) = chest {
                    targets.cells = vec![chest];
                } else {
                    targets.remaining_random = 1;
                    targets.next_fixed = targets.cells.len();
                }
            }
            Range::VerticalColumn => {
                let column = match chest {
                    Some(chest) => {
                        let chest_cells: Vec<_> = targets
                            .cells
                            .iter()
                            .copied()
                            .filter(|cell| cell.instance_id == chest.instance_id)
                            .collect();
                        best_axis(&chest_cells, Position::column, None)
                    }
                    None => best_axis(
                        &targets.cells,
                        Position::column,
                        Some(GRID_SIZE - 1 - caster_position.column()),
                    ),
                };
                targets
                    .cells
                    .retain(|cell| cell.position.column() == column);
            }
            Range::HorizontalRow => {
                let row = best_axis(&targets.cells, Position::row, None);
                targets.cells.retain(|cell| cell.position.row() == row);
            }
            Range::XShape => targets.cells.retain(|cell| {
                cell.position.row() == cell.position.column()
                    || cell.position.row() + cell.position.column() == GRID_SIZE - 1
            }),
            Range::CrossShape => targets.cells.retain(|cell| {
                cell.position.row() == GRID_SIZE / 2 || cell.position.column() == GRID_SIZE / 2
            }),
            Range::All => {}
        }
        Ok(targets)
    }
}

fn weighted_hit_count(min: u32, max: u32, random: &mut Random) -> Result<u32, Error> {
    if min == max {
        return Ok(min);
    }
    if !(1..=7).contains(&min) || !(min..=7).contains(&max) {
        return Err(Error::InvalidValue("Quest random Skill hit count"));
    }
    let mut candidates = Vec::new();
    for (offset, low) in (min..=min + (max - min) / 2).enumerate() {
        let high = max - offset as u32;
        // Each successive layer contributes (offset + 1)² copies of its endpoints.
        for _ in 0..(offset + 1).pow(2) {
            candidates.push(low);
            if high != low {
                candidates.push(high);
            }
        }
    }
    Ok(candidates[random.next_bounded(candidates.len() as u32) as usize])
}
