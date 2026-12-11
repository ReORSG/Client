use super::{RestoredWave, SkillReservation, SkillTargetCell};
use crate::{
    assets::{
        ability_source::Magnitude,
        game_assets::Sources,
        master_source::{AdditionalEffect, SkillSource, attribute},
        skill_code::{AttackModifier, MainEffect},
        skill_quest_logic::CalculationInput,
    },
    quest::runtime::queue::Side,
};
use game_logic::{
    Error, damage,
    formation::Position,
    model::{CharacterAttribute, SkillTargetRange},
    pseudorandom::Random,
};

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct AttackSkillHit {
    pub target_instance: u32,
    pub formation_slot: u8,
    pub damage: f32,
    pub hp_loss: f32,
    pub remaining_hp: f32,
    pub knocked_out: bool,
    pub options: u32,
    pub timing: SkillHitTiming,
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHitTiming {
    timing_gate: u8,
    range: &'static str,
    gx: u8,
    gy: u8,
    representative_gx: u8,
    representative_gy: u8,
    side_flag: bool,
    record_index: usize,
    hit_group_index: u32,
    repeat_count: u32,
}

impl SkillHitTiming {
    fn new(
        hit: Position,
        representative: Position,
        side: Side,
        range: SkillTargetRange,
        index: usize,
        (hit_group_index, repeat_count): (u32, u32),
    ) -> Self {
        let random = range == SkillTargetRange::Random;
        let (gx, gy) = crate::presentation::geometry::formation_grid(hit);
        let (representative_gx, representative_gy) =
            crate::presentation::geometry::formation_grid(representative);
        Self {
            timing_gate: u8::from(random),
            range: match range {
                SkillTargetRange::HorizontalRow => "horizontal_row",
                SkillTargetRange::VerticalColumn => "vertical_column",
                SkillTargetRange::CrossShape => "cross_shape",
                SkillTargetRange::XShape => "x_shape",
                _ => "other",
            },
            gx,
            gy,
            representative_gx,
            representative_gy,
            side_flag: side == Side::Ally,
            record_index: index,
            hit_group_index,
            repeat_count,
        }
    }
}

struct AttackDamage {
    value: f32,
    modifier: AttackModifier,
    fixed: bool,
    fixed_increase: f32,
    double_probability: Option<f32>,
    ignore_defense: bool,
}

impl AttackDamage {
    fn amount(
        &self,
        stats: Option<(f32, f32)>,
        weapon: CharacterAttribute,
        hit_index: u32,
        random: &mut Random,
    ) -> Result<f32, Error> {
        if self.fixed {
            return damage::quest_fixed_hit(
                self.value,
                self.fixed_increase,
                self.double_probability,
                0.0,
                random,
            );
        }
        let (attack, defense) = stats.ok_or(Error::InvalidValue("Quest Skill RATE stats"))?;
        // Ramp ATK = base ATK ? (1 + zero-based HIT index ? 100/1000).
        let sequence = if self.modifier == AttackModifier::IncreasingDamage {
            1.0 + hit_index as f32 * 0.1
        } else {
            1.0
        };
        let affinity = match self.modifier {
            AttackModifier::WeaponAffinity { advantage, .. } if attribute(advantage) == weapon => {
                1.5
            }
            AttackModifier::WeaponAffinity { disadvantage, .. }
                if attribute(disadvantage) == weapon =>
            {
                0.7
            }
            _ => 1.0,
        };
        let input = damage::Rate {
            attack,
            defense: if self.ignore_defense { 0.0 } else { defense },
            sequence,
            skill: self.value,
            affinity,
            hit_modifier: 1.0,
            extra: 0.0,
            critical: 1.0,
            reduction: 0.0,
        };
        damage::rate_before_cap(input, random)?.resolve_quest(self.double_probability, random)
    }
}

impl RestoredWave {
    fn fixed_skill_ability(
        &mut self,
        caster: u32,
        side: Side,
        sources: &Sources,
    ) -> Result<f32, Error> {
        let actor = &mut self
            .roster
            .find_mut(side, caster)
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor;
        for state in &mut actor.ability_states {
            let Some(source) = sources.abilities.get(&state.ability_id) else {
                continue;
            };
            if state.activated_this_turn
                || source.effect != "SELF_BUFF_FLAT_SKILL_DAMAGE"
                || source.condition != "ALWAYS"
            {
                continue;
            }
            let Some(values) = source.battle_values() else {
                continue;
            };
            if state.activation_count < values.max_activations
                && let Some(Magnitude::FixedSkillDamageMultiplier(multiplier)) = values.magnitude
            {
                state.activated_this_turn = true;
                state.activation_count += 1;
                return Ok(multiplier);
            }
        }
        Ok(1.0)
    }

    pub fn execute_ally_attack_skill(
        &mut self,
        reservation: SkillReservation,
        skill: &SkillSource,
        skill_power: f32,
        sources: &Sources,
    ) -> Result<Vec<AttackSkillHit>, Error> {
        if self.active_skill != Some(reservation) || skill.id != reservation.skill_id {
            return Err(Error::InvalidValue("Quest active attack Skill mismatch"));
        }
        let hits = self.execute_attack_skill(
            (reservation.instance_id, Side::Ally),
            skill,
            skill_power,
            sources,
        )?;
        self.active_skill = None;
        self.queues.finish_skill();
        Ok(hits)
    }

    pub(super) fn execute_attack_skill(
        &mut self,
        (caster, side): (u32, Side),
        skill: &SkillSource,
        skill_power: f32,
        sources: &Sources,
    ) -> Result<Vec<AttackSkillHit>, Error> {
        if !skill_power.is_finite() || skill_power < 0.0 {
            return Err(Error::InvalidValue("Quest attack Skill modifiers"));
        }
        if skill.unresolved_rule().is_some() {
            return Err(Error::InvalidValue(
                "blocked_spec: unresolved Quest Skill rule",
            ));
        }
        let values = skill
            .battle_values()
            .map_err(|_| Error::InvalidValue("Quest attack Skill values"))?;
        let MainEffect::Attack(code) = values.main else {
            return Err(Error::InvalidValue("Quest attack Skill"));
        };
        let component = skill
            .quest_attack_component(0.0)
            .map_err(|_| Error::InvalidValue("Quest attack Skill component"))?;
        let allow_fixed_increase = if code.fixed_damage {
            match sources.skill_quest_logic.get(&skill.id) {
                Some(CalculationInput::FixedDamageAbility(enabled)) => *enabled,
                _ => {
                    return Err(Error::InvalidValue(
                        "Quest fixed Skill Ability mapping is unresolved",
                    ));
                }
            }
        } else {
            false
        };
        let fixed_increase =
            if allow_fixed_increase && self.has_attack_skill_target(caster, side, &component) {
                self.fixed_skill_ability(caster, side, sources)?
            } else {
                1.0
            };
        // Formation scales the authored Skill value by (1 + signed SkillPower correction).
        let plan = AttackDamage {
            value: component.effect.correction_value * skill_power,
            modifier: code.modifier,
            fixed: code.fixed_damage,
            fixed_increase,
            ignore_defense: values
                .sub_effects
                .contains(&AdditionalEffect::IgnoreDefense),
            double_probability: values.sub_effects.iter().find_map(|effect| match effect {
                AdditionalEffect::DoubleDamagePerHit { probability } => Some(*probability),
                _ => None,
            }),
        };
        let target_side = super::roster::opposing_side(side);
        let attack = if plan.fixed {
            None
        } else {
            let (attack, _) = self
                .effective_stats(caster, side, sources)
                .map_err(|_| Error::InvalidValue("Quest Skill attacker stats"))?;
            Some(attack)
        };
        let mut targets = self.prepare_attack_skill_targets(caster, side, &component)?;
        let random = component.effect.target_range == SkillTargetRange::Random;
        let repeat_count = if random {
            targets.random_hits_remaining()
        } else if component.code == "V_LINE_3" {
            3
        } else {
            1
        };
        let mut hits = Vec::new();
        while let Some(target) = targets.next_target(&mut self.controls.random) {
            // Zero-based repetition = confirmed count − remaining attempts − 1.
            let hit_group_index = if random {
                repeat_count - targets.random_hits_remaining() - 1
            } else {
                targets.fixed_group(hits.len())
            };
            let stats = if let Some(attack) = attack {
                let (_, defense) = self
                    .effective_stats(target.instance_id, target_side, sources)
                    .map_err(|_| Error::InvalidValue("Quest Skill defender stats"))?;
                Some((attack, defense))
            } else {
                None
            };
            let defender = self
                .roster
                .find(target_side, target.instance_id)
                .ok_or(Error::InvalidFormation)?;
            let timing = SkillHitTiming::new(
                target.position,
                Position::new(defender.formation_slot)?,
                target_side,
                component.effect.target_range,
                hits.len(),
                (hit_group_index, repeat_count),
            );
            let amount = plan.amount(
                stats,
                defender.battle.actor.attribute,
                hit_group_index,
                &mut self.controls.random,
            )?;
            hits.push(self.apply_attack_skill_damage(
                target,
                target_side,
                amount,
                timing,
                sources,
            )?);
            if component.code == "RND_2_5_RAMP"
                && hits.last().is_some_and(|hit| hit.remaining_hp == 0.0)
            {
                break;
            }
        }
        if component.code == "RND_2_5_RAMP" {
            let generated = hits.len() as u32;
            for hit in &mut hits {
                hit.timing.repeat_count = generated;
            }
        }
        for effect in values.sub_effects.iter().filter(|effect| {
            !matches!(
                effect,
                AdditionalEffect::DoubleDamagePerHit { .. } | AdditionalEffect::IgnoreDefense
            )
        }) {
            if let AdditionalEffect::HitStatus { probability } = *effect {
                self.apply_confirmed_hit_status(
                    target_side,
                    &hits,
                    probability,
                    values
                        .sub_effects
                        .contains(&AdditionalEffect::EnhancePoison),
                    sources,
                )?;
            } else {
                self.apply_post_skill_effect(caster, side, effect, skill_power)?;
            }
        }
        Ok(hits)
    }

    fn apply_confirmed_hit_status(
        &mut self,
        side: Side,
        hits: &[AttackSkillHit],
        probability: Option<f32>,
        enhanced_poison: bool,
        sources: &Sources,
    ) -> Result<(), Error> {
        use game_logic::model::StatusAbnormalityID as Status;
        const ORDER: [Status; 5] = [
            Status::Poison,
            Status::Blindness,
            Status::Silence,
            Status::RangeAttackDisabled,
            Status::Coma,
        ];
        for hit in hits {
            let target = self
                .roster
                .find_mut(side, hit.target_instance)
                .ok_or(Error::InvalidFormation)?;
            if target.battle.actor.hp.current_hp <= 0.0 {
                continue;
            }
            let random = &mut self.controls.random;
            let status = ORDER[random.next_bounded(ORDER.len() as u32) as usize];
            if probability.is_some_and(|rate| !random.probability(rate))
                || target
                    .battle
                    .has_special(super::combatant_state::SpecialCode::StatusImmunity)
                || super::normal_status::resists(&mut target.battle.actor, status, sources, random)
            {
                continue;
            }
            game_logic::status_abnormality::apply_with_poison(
                &mut target.battle.actor,
                status,
                enhanced_poison,
            );
            if status == Status::Coma {
                super::wave_actions::clear_incapacitated_actions(
                    &mut self.queues,
                    &mut self.reserved_skills,
                    &mut self.controls.panels,
                    target.instance_id,
                    random,
                )?;
                target.battle.timing.enabled = false;
            }
        }
        Ok(())
    }

    fn apply_attack_skill_damage(
        &mut self,
        cell: SkillTargetCell,
        side: Side,
        amount: f32,
        timing: SkillHitTiming,
        sources: &Sources,
    ) -> Result<AttackSkillHit, Error> {
        let target = self
            .roster
            .find_mut(side, cell.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let mut actor = target.battle.actor.clone();
        let before = actor.hp.current_hp;
        let amount = target.battle.hit_damage(amount);
        let resolved = super::damage_math::resolve_damage(
            &mut actor,
            amount,
            sources,
            &mut self.controls.random,
        )?;
        let remaining_hp = resolved.remaining_hp;
        let knocked_out = before > 0.0 && remaining_hp == 0.0;
        if knocked_out && side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                &self.metadata,
                self.wave_index,
                cell.instance_id,
                &mut self.controls.random,
            )?;
        }
        if knocked_out {
            super::wave_actions::clear_incapacitated_actions(
                &mut self.queues,
                &mut self.reserved_skills,
                &mut self.controls.panels,
                cell.instance_id,
                &mut self.controls.random,
            )?;
            target.battle.timing.enabled = false;
        }
        target.battle.actor = actor;
        if knocked_out {
            self.record_ally_ko(cell.instance_id, side);
            self.evaluate_knockout_abilities(cell.instance_id, side);
        }
        Ok(AttackSkillHit {
            target_instance: cell.instance_id,
            formation_slot: cell.position.value(),
            damage: resolved.damage.trunc(),
            hp_loss: resolved.hp_loss,
            remaining_hp,
            knocked_out,
            options: if timing.timing_gate == 0 {
                crate::quest::hit_options::BYPASS_DAMAGE_LOCK
            } else {
                0
            },
            timing,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_skill_consumes_the_minimum_damage_draw_at_the_binary32_boundary() {
        let skill = AttackDamage {
            value: 1.0,
            modifier: AttackModifier::None,
            fixed: false,
            fixed_increase: 1.0,
            ignore_defense: false,
            double_probability: None,
        };
        // The first sample gives R = 1, and the next minimum-damage sample gives 250 + 30.
        let mut random = Random::from_state(13_119_123_140_754_715_027);
        let damage = skill
            .amount(
                Some((f32::from_bits(0x43d6_2aaa), 385.0)),
                CharacterAttribute::Slash,
                0,
                &mut random,
            )
            .unwrap();
        assert_eq!(damage.to_bits(), 0x4395_ffff);
        assert_eq!(random.state(), 11_106_952_103_188_456_189);
    }
}
