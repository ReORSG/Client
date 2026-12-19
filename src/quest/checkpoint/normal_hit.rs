use super::{NormalAction, RestoredWave};
use crate::assets::game_assets::Sources;
use crate::quest::hit_options::CAMERA_SHAKE;
use crate::quest::runtime::{Panel, gauge, queue::Side};
use game_logic::{
    Error,
    damage::Normal,
    model::{CharacterBattle, StatusAbnormalityID},
    party::formation::{self, Position},
    status_abnormality,
};

const GAUGE_ON_DAMAGE: u32 = 1 << 5;
const BLINDNESS_HIT_RATE: f32 = 0.5;
const EVASION: u32 = 1 << 8;

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct NormalHitResult {
    pub target_instance: u32,
    pub original_target_instance: u32,
    pub damage: f32,
    pub hp_loss: f32,
    pub remaining_hp: f32,
    pub knocked_out: bool,
    pub options: u32,
    pub missed: bool,
    pub evaded: bool,
    pub status_applied: Option<u32>,
    pub counter: Option<super::NormalCounterResult>,
    pub pursuit: Option<super::SecondaryHitResult>,
}

pub struct NormalHitModifiers {
    pub hp_bonus: f32,
    pub attach: f32,
    pub attack: f32,
    pub critical: f32,
    pub type_up: f32,
    pub type_down: f32,
    pub reduction: f32,
    pub ignores_defense: bool,
}

impl Default for NormalHitModifiers {
    fn default() -> Self {
        Self {
            hp_bonus: 0.0,
            attach: 1.0,
            attack: 1.0,
            critical: 1.0,
            type_up: 1.0,
            type_down: 1.0,
            reduction: 0.0,
            ignores_defense: false,
        }
    }
}

pub(super) fn gauge_limit(actor: &CharacterBattle) -> u16 {
    // Gauge cap = 100 × occupied Skill slots.
    100 * (u16::from(actor.skill_state.skill_id != 0) + u16::from(actor.uf_skill_state.is_some()))
}

impl RestoredWave {
    pub fn apply_prepared_normal_hit(
        &mut self,
        action: &NormalAction,
        index: usize,
        modifiers: NormalHitModifiers,
        sources: &Sources,
    ) -> Result<NormalHitResult, Error> {
        let target = self
            .active_normal
            .as_ref()
            .filter(|active| {
                active.instance_id == action.instance_id && active.next_target == index
            })
            .and_then(|active| active.targets.as_ref()?.targets.get(index))
            .ok_or(Error::InvalidValue(
                "Quest normal hit index is out of order",
            ))?
            .original_target_instance;
        self.apply_normal_hit(action, target, modifiers, sources)
    }

    /// Resolves the occupied attack cells after the caller resolves any targeting origin.
    pub fn normal_target_cells(
        &self,
        action: &NormalAction,
        origin: Option<Position>,
    ) -> Result<Vec<(u8, u32)>, Error> {
        if !self.active_normal.as_ref().is_some_and(|active| {
            active.instance_id == action.instance_id && !active.replaced_by_skill
        }) {
            return Err(Error::InvalidValue("active Quest normal action"));
        }
        let (attackers, defenders) = self.roster.sides(action.side);
        let attacker = attackers
            .iter()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let mut positions = Vec::new();
        let mut occupants = Vec::new();
        for target in defenders.iter().filter(|placed| {
            placed.battle.actor.hp.current_hp > 0.0 && !self.is_retired(placed.instance_id)
        }) {
            for &slot in &target.occupied_slots {
                positions.push(Position::new(slot)?);
                occupants.push(target.instance_id);
            }
        }
        let single = status_abnormality::contains(
            &attacker.battle.actor,
            StatusAbnormalityID::RangeAttackDisabled,
        );
        Ok(formation::normal_targets(
            attacker.battle.actor.attribute,
            Position::new(attacker.formation_slot)?,
            &positions,
            origin,
            single,
        )
        .into_iter()
        .map(|index| (positions[index].value(), occupants[index]))
        .collect())
    }

    /// Checks accuracy and resolves a normal hit using current battle stats and hit modifiers.
    pub fn apply_normal_hit(
        &mut self,
        action: &NormalAction,
        original_target_instance: u32,
        modifiers: NormalHitModifiers,
        sources: &Sources,
    ) -> Result<NormalHitResult, Error> {
        let active = self
            .active_normal
            .as_mut()
            .filter(|active| active.instance_id == action.instance_id && !active.replaced_by_skill)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if let Some(targets) = &active.targets
            && targets
                .targets
                .get(active.next_target)
                .map(|target| target.original_target_instance)
                != Some(original_target_instance)
        {
            return Err(Error::InvalidValue("Quest normal hit is out of order"));
        }
        active.hit_started = true;
        let shake_pending = active.shake_pending;
        let check_status = !active.status_checked.contains(&original_target_instance);
        let continue_after_counter = active.counter_knocked_out_attacker;
        let action_modifiers = active.modifiers;
        let cover = match active.cover {
            super::normal_cover::Cover::Resolved(Some(holder)) => Some(holder),
            _ => None,
        };
        let target_instance = cover.unwrap_or(original_target_instance);
        let already_hit = active.reactions.contains(target_instance);
        let target_side = super::roster::opposing_side(action.side);
        let (effective_attack, _) = self
            .effective_stats(action.instance_id, action.side, sources)
            .map_err(|_| Error::InvalidValue("Quest attacker stats"))?;
        let (_, effective_defense) = self
            .effective_stats(target_instance, target_side, sources)
            .map_err(|_| Error::InvalidValue("Quest defender stats"))?;
        let (attackers, defenders) = self.roster.sides_mut(action.side);
        let source = attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let target = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == target_instance)
            .ok_or(Error::InvalidFormation)?;
        let before_hp = target.battle.actor.hp.current_hp;
        if !(super::wave_actions::can_act(&source.battle.actor)
            || (continue_after_counter && source.battle.actor.hp.current_hp == 0.0))
            || !before_hp.is_finite()
            || before_hp < 0.0
            || (before_hp == 0.0 && !already_hit)
            || before_hp > target.battle.actor.hp.max_hp
        {
            return Err(Error::InvalidValue("Quest normal hit actor or target"));
        }
        let mut random = self.controls.random.clone();
        let mut combo = self.combo;
        let before_combo = combo.value();
        let combo_multiplier = if action.side == Side::Ally {
            combo.normal_ally_hit()
        } else {
            1.0
        };
        let NormalHitModifiers {
            hp_bonus,
            attach,
            attack,
            critical,
            type_up,
            type_down,
            reduction,
            ignores_defense,
        } = modifiers;
        if [attach, attack]
            .into_iter()
            .any(|value| !value.is_finite() || value < 0.0)
        {
            return Err(Error::InvalidValue("damage input"));
        }
        let evasion = if cover.is_some() || before_hp == 0.0 {
            super::normal_evasion::Evasion::default()
        } else {
            super::normal_evasion::evaluate(
                &source.battle.actor,
                &target.battle.actor,
                sources,
                &mut random,
            )
        };
        if evasion.defender_slot.is_some() {
            super::normal_evasion::mark(&mut target.battle.actor, evasion.defender_slot);
            self.controls.random = random;
            let options = self.active_normal.as_mut().map_or(EVASION, |active| {
                active.next_target += 1;
                EVASION | active.reactions.record(target_instance)
            });
            let counter = self.resolve_normal_counter(action, target_instance, sources)?;
            return Ok(NormalHitResult {
                target_instance,
                original_target_instance,
                damage: 0.0,
                hp_loss: 0.0,
                remaining_hp: before_hp,
                knocked_out: false,
                options: options | crate::quest::hit_options::SUPPRESS_DAMAGE_NUMBER,
                missed: true,
                evaded: true,
                status_applied: None,
                counter,
                pursuit: None,
            });
        }
        if status_abnormality::contains(&source.battle.actor, StatusAbnormalityID::Blindness)
            && !random.probability(BLINDNESS_HIT_RATE)
        {
            super::normal_evasion::mark(&mut source.battle.actor, evasion.attacker_slot);
            if let Some(active) = &mut self.active_normal {
                active.next_target += 1;
            }
            self.controls.random = random;
            let counter = self.resolve_normal_counter(action, target_instance, sources)?;
            return Ok(NormalHitResult {
                target_instance,
                original_target_instance,
                damage: 0.0,
                hp_loss: 0.0,
                remaining_hp: before_hp,
                knocked_out: false,
                options: 0,
                missed: true,
                evaded: false,
                status_applied: None,
                counter,
                pursuit: None,
            });
        }
        if cover.is_none() && before_hp > 0.0 {
            let before_accuracy = std::mem::replace(&mut self.controls.random, random);
            let counter = self.resolve_counter(
                action,
                target_instance,
                super::normal_counter::CounterKind::Evasion,
                sources,
            );
            if let Ok(Some(counter)) = counter {
                let options = self.active_normal.as_mut().map_or(EVASION, |active| {
                    active.next_target += 1;
                    EVASION | active.reactions.record(target_instance)
                });
                return Ok(NormalHitResult {
                    target_instance,
                    original_target_instance,
                    damage: 0.0,
                    hp_loss: 0.0,
                    remaining_hp: before_hp,
                    knocked_out: false,
                    options: options | crate::quest::hit_options::SUPPRESS_DAMAGE_NUMBER,
                    missed: true,
                    evaded: true,
                    status_applied: None,
                    counter: Some(counter),
                    pursuit: None,
                });
            }
            random = std::mem::replace(&mut self.controls.random, before_accuracy);
            counter?;
        }
        // Fold C × attach × attack × M_next in f32 before the shared damage
        // calculation continues with critical × type_up × type_down.
        let attack = action_modifiers.attack * attack;
        let prefix = ((combo_multiplier * attach) * attack) * action.next_attack_multiplier;
        let tray = match action.panel {
            Panel::DamageOneAndHalf => 1.5,
            Panel::DamageDouble => 2.0,
            _ => 1.0,
        };
        let input = Normal {
            attack: effective_attack,
            defense: if ignores_defense || action_modifiers.ignores_defense {
                0.0
            } else {
                effective_defense
            },
            hp_bonus,
            multipliers: [prefix, critical, type_up, type_down, 1.0, 1.0],
            tray,
            reduction,
        };
        let (attackers, defenders) = self.roster.sides_mut(action.side);
        let source = attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let target = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == target_instance)
            .ok_or(Error::InvalidFormation)?;
        let mut defender = target.battle.actor.clone();
        let status = if check_status && (before_hp > 0.0 || cover.is_some()) {
            super::normal_status::evaluate(
                &source.battle.actor,
                &mut defender,
                cover.is_some(),
                target
                    .battle
                    .has_special(super::combatant_state::SpecialCode::StatusImmunity),
                sources,
                &mut random,
            )
        } else {
            super::normal_status::Outcome::default()
        };
        let (damage, display_options) = target
            .battle
            .hit_damage(super::damage_math::normal(input, &mut random)?);
        if action.side == Side::Ally {
            self.last_ally_attacker = source.battle.actor.id;
        }
        let survived = super::damage_math::resolves_lethal_survival(
            &mut defender,
            before_hp,
            damage,
            sources,
            &mut random,
        )?;
        // Survival fixes HP at min(before, 1); otherwise HP drops by at most its current value.
        let next_hp = if survived {
            before_hp.min(1.0)
        } else {
            before_hp - before_hp.min(damage)
        };
        let hp_loss = before_hp - next_hp;
        let damage = super::damage_math::reported_damage(damage, hp_loss, survived);
        let knocked_out = before_hp > 0.0 && next_hp == 0.0;
        let immediate_knockout = knocked_out && cover.is_none();
        if immediate_knockout && target_side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                self.wave_index,
                target_instance,
                &mut random,
            )?;
        }
        if immediate_knockout
            || (next_hp > 0.0 && status.applied == Some(StatusAbnormalityID::Coma))
        {
            super::wave_actions::clear_incapacitated_actions(
                &mut self.queues,
                &mut self.reserved_skills,
                &mut self.controls.panels,
                target_instance,
                &mut random,
            )?;
            target.battle.timing.enabled = false;
        }
        source.battle.skill_gauge = gauge::add(
            source.battle.skill_gauge,
            gauge::normal_hit(action.side, before_combo),
            gauge_limit(&source.battle.actor),
        );
        super::normal_evasion::mark(&mut source.battle.actor, evasion.attacker_slot);
        super::normal_evasion::mark(&mut source.battle.actor, status.source_slot);
        target.battle.skill_gauge = gauge::add(
            target.battle.skill_gauge,
            gauge::damage_received(target_side, GAUGE_ON_DAMAGE, damage),
            gauge_limit(&defender),
        );
        defender.hp.current_hp = next_hp;
        target.battle.actor = defender;
        if knocked_out {
            target.battle.timing.enabled = false;
        }
        self.controls.random = random;
        self.combo = combo;
        let mut options =
            GAUGE_ON_DAMAGE | display_options | if shake_pending { CAMERA_SHAKE } else { 0 };
        if let Some(active) = self.active_normal.as_mut() {
            active.next_target += 1;
            active.status_checked.insert(original_target_instance);
            active.shake_pending = false;
            active.cover_knocked_out |= knocked_out && cover.is_some();
            options |= active.reactions.record(target_instance);
        }
        let pursuit = self.resolve_normal_pursuit(
            action,
            original_target_instance,
            target_instance,
            sources,
        )?;
        if pursuit.is_some()
            && let Some(active) = &mut self.active_normal
        {
            active.pursuit_succeeded.insert(original_target_instance);
        }
        let pursued = self
            .active_normal
            .as_ref()
            .is_some_and(|active| active.pursuit_succeeded.contains(&original_target_instance));
        let counter = if immediate_knockout {
            self.record_ally_ko(target_instance, target_side);
            self.evaluate_knockout(target_instance, target_side, Some((action, sources)))?
        } else if !pursued {
            self.resolve_normal_counter(action, original_target_instance, sources)?
        } else {
            None
        };
        Ok(NormalHitResult {
            target_instance,
            original_target_instance,
            damage: damage.trunc(),
            hp_loss,
            remaining_hp: next_hp,
            knocked_out: immediate_knockout,
            options,
            missed: false,
            evaded: false,
            status_applied: status.applied.map(|status| status as u32),
            counter,
            pursuit,
        })
    }
}
