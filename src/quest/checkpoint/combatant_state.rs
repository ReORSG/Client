use super::scheduling::valid_wait_bounds;
use crate::assets::{game_assets::Sources, skill_code::MainEffect};
use crate::quest::data::{F32Bits, present_option};
use game_logic::model::{
    AbilityBattleState, AbilityEffectID, BuffDebuffEffectState, BuffDebuffState, CharacterBattle,
    SkillBattleState, StatusAbnormalityID, StatusAbnormalityState,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CombatantState {
    pub(super) hp: F32Bits,
    individual_turn_count: u32,
    remaining_wait_seconds: F32Bits,
    remaining_wait_max_seconds: F32Bits,
    pub(super) speed_base: u8,
    speed_current: u8,
    order_score: F32Bits,
    act_time_enabled: bool,
    pub(super) skill_gauge: u16,
    buff_debuff_state: u8,
    buff_debuff_effect: Corrections,
    status_abnormalities: Vec<Status>,
    skill_state: SkillState,
    #[serde(deserialize_with = "present_option")]
    uf_skill_state: Option<SkillState>,
    ability_states: Vec<AbilityState>,
    skill_temporary_effects: Vec<SavedTemporarySkill>,
    skill_reaction_used_effects: Vec<u32>,
    pub(super) skill_next_attack_damage: Vec<SavedNextAttack>,
    pub(super) skill_special_effects: Vec<SavedSpecialSkill>,
    #[serde(skip)]
    pub(super) special_values: SpecialValues,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
pub(super) enum SpecialCode {
    #[serde(rename = "SELF_BUFF_NORMAL_ATTACK_DAMAGE")]
    NormalAttackDamage,
    #[serde(rename = "SELF_BUFF_MAX_HP")]
    MaxHp,
    #[serde(rename = "SELF_IMMUNE_ENEMY_STATUS_SKILL")]
    StatusImmunity,
    #[serde(rename = "SELF_NULLIFY_RECEIVED_DAMAGE")]
    DamageNullification,
}

impl SpecialCode {
    pub(super) fn from_main(effect: MainEffect) -> Option<Self> {
        Some(match effect {
            MainEffect::NormalAttackDamage => Self::NormalAttackDamage,
            MainEffect::MaxHp => Self::MaxHp,
            MainEffect::StatusImmunity => Self::StatusImmunity,
            MainEffect::DamageNullification => Self::DamageNullification,
            _ => return None,
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SavedSpecialSkill {
    pub source_skill_id: u32,
    pub code: SpecialCode,
    #[serde(deserialize_with = "present_option")]
    pub remaining_turns: Option<u32>,
}

#[derive(Default)]
pub(super) struct SpecialValues {
    pub attack_bonus: f32,
    pub max_hp_bonus: f32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Corrections {
    attack_buff: F32Bits,
    attack_debuff: F32Bits,
    defense_buff: F32Bits,
    defense_debuff: F32Bits,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Status {
    status_id: u8,
    elapsed_turns: u32,
    poison_cycle_turns: u32,
    poison_strength_permille: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SkillState {
    skill_id: u32,
    activation_count: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AbilityState {
    ability_id: u32,
    activation_count: u32,
    activated_this_turn: bool,
    ally_ko_stack_count: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedTemporarySkill {
    pub source_skill_id: u32,
    pub ability_effect_id: u32,
    pub remaining_turns: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedNextAttack {
    pub source_skill_id: u32,
    pub damage_multiplier: F32Bits,
}

impl From<SkillState> for SkillBattleState {
    fn from(saved: SkillState) -> Self {
        Self {
            skill_id: saved.skill_id,
            activation_count: saved.activation_count,
        }
    }
}

pub struct RestoredCombatant {
    pub actor: CharacterBattle,
    pub timing: crate::quest::runtime::order::Timing,
    pub individual_turn_count: u32,
    pub skill_gauge: u16,
    pub temporary_skills: Vec<SavedTemporarySkill>,
    pub skill_reaction_used_effects: BTreeSet<AbilityEffectID>,
    pub next_normal_attack: Vec<SavedNextAttack>,
    pub(super) special_skills: Vec<SavedSpecialSkill>,
    pub(super) base_max_hp: f32,
    pub(super) special_values: SpecialValues,
}

impl RestoredCombatant {
    pub(super) fn new_battle(actor: CharacterBattle, speed: u8) -> Result<Self, game_logic::Error> {
        Ok(Self {
            base_max_hp: actor.hp.max_hp,
            actor,
            timing: crate::quest::runtime::order::Timing::new(speed, speed)?,
            individual_turn_count: 0,
            skill_gauge: 0,
            temporary_skills: Vec::new(),
            skill_reaction_used_effects: BTreeSet::new(),
            next_normal_attack: Vec::new(),
            special_skills: Vec::new(),
            special_values: SpecialValues::default(),
        })
    }
}

/// Restores saved battle state into an actor built from the verified static inputs.
pub fn restore_combatant(
    state: &serde_json::Value,
    actor: CharacterBattle,
    ally: bool,
    wave: u32,
) -> Result<RestoredCombatant, String> {
    let state = CombatantState::deserialize(state).map_err(|error| error.to_string())?;
    if !state.skill_special_effects.is_empty() {
        return Err("Saved Quest special Skills require verified Master and Formation".into());
    }
    state.restore(actor, ally, wave)
}

impl CombatantState {
    pub(super) fn restore(
        self,
        mut actor: CharacterBattle,
        ally: bool,
        wave: u32,
    ) -> Result<RestoredCombatant, String> {
        let state = self;
        state.validate(ally, wave)?;
        let base_max_hp = actor.hp.max_hp;
        // Effective maximum = base maximum × (1 + saved Skill's derived correction).
        actor.hp.max_hp = base_max_hp * (1.0 + state.special_values.max_hp_bonus);
        let hp = state.hp.value();
        if wave == 0 || !actor.hp.max_hp.is_finite() || hp > actor.hp.max_hp {
            return Err("Invalid saved Quest combatant HP or Wave".into());
        }
        actor.hp.current_hp = hp;
        actor.buff_debuff_state = BuffDebuffState::try_from(u32::from(state.buff_debuff_state))
            .map_err(|error| error.to_string())?;
        let correction = state.buff_debuff_effect;
        actor.buff_debuff_effect = BuffDebuffEffectState {
            attack_buff: correction.attack_buff.value(),
            attack_debuff: correction.attack_debuff.value(),
            defense_buff: correction.defense_buff.value(),
            defense_debuff: correction.defense_debuff.value(),
        };
        actor.status_abnormalities = state
            .status_abnormalities
            .into_iter()
            .map(|status| {
                Ok(StatusAbnormalityState {
                    status_id: StatusAbnormalityID::try_from(u32::from(status.status_id))
                        .map_err(|error| error.to_string())?,
                    elapsed_turns: status.elapsed_turns,
                    poison_cycle_turns: status.poison_cycle_turns,
                    poison_strength_permille: status.poison_strength_permille,
                })
            })
            .collect::<Result<_, String>>()?;
        actor.skill_state = state.skill_state.into();
        actor.uf_skill_state = state.uf_skill_state.map(Into::into);
        actor.ability_states = state
            .ability_states
            .into_iter()
            .map(|ability| AbilityBattleState {
                ability_id: ability.ability_id,
                activation_count: ability.activation_count,
                activated_this_turn: ability.activated_this_turn,
                ally_ko_stack_count: ability.ally_ko_stack_count,
            })
            .collect();
        let timing = crate::quest::runtime::order::Timing {
            speed_base: state.speed_base,
            speed_current: state.speed_current,
            remaining: state.remaining_wait_seconds.value(),
            maximum: state.remaining_wait_max_seconds.value(),
            score: state.order_score.value(),
            enabled: state.act_time_enabled,
        };
        let skill_reaction_used_effects = state
            .skill_reaction_used_effects
            .into_iter()
            .map(AbilityEffectID::try_from)
            .collect::<Result<_, _>>()
            .map_err(|error| error.to_string())?;
        Ok(RestoredCombatant {
            actor,
            timing,
            individual_turn_count: state.individual_turn_count,
            skill_gauge: state.skill_gauge,
            temporary_skills: state.skill_temporary_effects,
            skill_reaction_used_effects,
            next_normal_attack: state.skill_next_attack_damage,
            special_skills: state.skill_special_effects,
            base_max_hp,
            special_values: state.special_values,
        })
    }
}

impl Corrections {
    fn flags(&self) -> Result<u8, &'static str> {
        let [attack_buff, attack_debuff, defense_buff, defense_debuff] = [
            self.attack_buff,
            self.attack_debuff,
            self.defense_buff,
            self.defense_debuff,
        ]
        .map(F32Bits::value);
        if [attack_buff, attack_debuff, defense_buff, defense_debuff]
            .iter()
            .any(|value| *value < 0.0)
        {
            return Err("Invalid saved Quest buff magnitude");
        }
        Ok(u8::from(attack_buff > 0.0 || defense_buff > 0.0)
            | (u8::from(attack_debuff > 0.0 || defense_debuff > 0.0) << 1))
    }
}

impl CombatantState {
    fn validate(&self, ally: bool, wave: u32) -> Result<(), &'static str> {
        let wait = self.remaining_wait_seconds.value();
        if self.hp.value() < 0.0
            || !valid_wait_bounds(wait, self.remaining_wait_max_seconds.value())
            || crate::quest::runtime::order::Timing::new(self.speed_base, self.speed_current)
                .is_err()
            || !super::valid_individual_turn_count(self.individual_turn_count, ally, wave)
            || self.buff_debuff_effect.flags()? != self.buff_debuff_state
        {
            return Err("Invalid saved Quest combatant stats");
        }
        let mut statuses = BTreeSet::new();
        for status in &self.status_abnormalities {
            if status.status_id > 4
                || status.elapsed_turns == 0
                || !statuses.insert(status.status_id)
                || (status.status_id == 0
                    && (status.poison_cycle_turns >= 12
                        || !matches!(status.poison_strength_permille, 100 | 200)))
                || (status.status_id != 0
                    && (status.poison_cycle_turns != 0 || status.poison_strength_permille != 0))
                || ((1..=3).contains(&status.status_id) && status.elapsed_turns > 24)
            {
                return Err("Invalid saved Quest status state");
            }
        }
        self.validate_usage(ally)?;
        self.validate_skill_effects()
    }

    pub(super) fn validate_sources(
        &self,
        expected: &crate::quest::data::SkillMapping,
        sources: &Sources,
    ) -> Result<(), &'static str> {
        if self.skill_state.skill_id != expected.skill1_id.unwrap_or(0)
            || self.uf_skill_state.as_ref().map(|skill| skill.skill_id) != expected.skill2_id
        {
            return Err("Saved Quest Skill slots do not match their source");
        }
        let main_effect = |id| {
            sources
                .skills
                .get(&id)
                .and_then(|source| MainEffect::parse(&source.main_effect))
        };
        for skill in std::iter::once(&self.skill_state).chain(self.uf_skill_state.iter()) {
            if skill.skill_id == 0 {
                continue;
            }
            let effect = main_effect(skill.skill_id).ok_or("Unknown saved Quest Skill")?;
            if matches!(
                effect,
                MainEffect::Stat(_) | MainEffect::NextNormalAttackDamage
            ) && skill.activation_count > 1
            {
                return Err("Saved Quest Skill usage exceeds its activation limit");
            }
        }
        for ability in self
            .ability_states
            .iter()
            .filter(|ability| ability.ability_id != 0)
        {
            let source = sources
                .abilities
                .get(&ability.ability_id)
                .ok_or("Unknown saved Quest Ability")?;
            if (source.effect == "SELF_SURVIVE_HP1" && ability.activation_count > 1)
                || (ability.ally_ko_stack_count != 0
                    && source.condition != "SCALE_WITH_ALLY_KO_COUNT")
            {
                return Err("Invalid saved Quest Ability usage or KO stack");
            }
        }
        for effect in &self.skill_temporary_effects {
            let expected_code = match effect.ability_effect_id {
                3 => MainEffect::Counter,
                11 => MainEffect::Taunt,
                12 => MainEffect::FollowUpFriend,
                _ => return Err("Unknown saved Quest temporary effect"),
            };
            if main_effect(effect.source_skill_id) != Some(expected_code) {
                return Err("Saved Quest temporary effect does not match its source");
            }
        }
        for effect in &self.skill_special_effects {
            if main_effect(effect.source_skill_id).and_then(SpecialCode::from_main)
                != Some(effect.code)
            {
                return Err("Saved Quest special Skill does not match its source");
            }
        }
        if self.skill_next_attack_damage.iter().any(|effect| {
            main_effect(effect.source_skill_id) != Some(MainEffect::NextNormalAttackDamage)
        }) {
            return Err("Saved Quest next-attack effect does not match its source");
        }
        Ok(())
    }

    fn validate_usage(&self, ally: bool) -> Result<(), &'static str> {
        let main = self.skill_state.skill_id;
        let uf = self.uf_skill_state.as_ref().map(|skill| skill.skill_id);
        // Skill gauge cap = 100 × the number of occupied Skill slots.
        let limit = 100 * (u16::from(main != 0) + u16::from(uf.is_some()));
        if (main == 0 && self.skill_state.activation_count != 0)
            || uf == Some(0)
            || uf == Some(main)
            || self.skill_gauge > limit
            || self.ability_states.len() != if ally { 2 } else { 0 }
            || self.ability_states.iter().any(|ability| {
                ability.ability_id == 0
                    && (ability.activation_count != 0
                        || ability.activated_this_turn
                        || ability.ally_ko_stack_count != 0)
            })
        {
            return Err("Invalid saved Quest Skill or Ability usage");
        }
        Ok(())
    }

    fn validate_skill_effects(&self) -> Result<(), &'static str> {
        if self
            .skill_reaction_used_effects
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
            || self.skill_reaction_used_effects.iter().any(|&id| {
                !matches!(
                    AbilityEffectID::try_from(id),
                    Ok(AbilityEffectID::Counter
                        | AbilityEffectID::DrawAggro
                        | AbilityEffectID::Pursuit)
                )
            })
        {
            return Err("Invalid saved Quest Skill reaction usage");
        }
        let owns = |id| {
            id != 0
                && (id == self.skill_state.skill_id
                    || self
                        .uf_skill_state
                        .as_ref()
                        .is_some_and(|skill| skill.skill_id == id))
        };
        let mut effects = BTreeSet::new();
        for effect in &self.skill_temporary_effects {
            if !owns(effect.source_skill_id)
                || !matches!(effect.ability_effect_id, 3 | 11 | 12)
                || !(1..=10).contains(&effect.remaining_turns)
                || !effects.insert(effect.ability_effect_id)
            {
                return Err("Invalid saved Quest temporary Skill");
            }
        }
        let mut sources = BTreeSet::new();
        // Maximum individual multiplier = 1 + ((7 - 1) × 0.35) × (1 + 0.5).
        let maximum = 1.0_f32 + (7.0_f32 * 0.35) * 1.5;
        for effect in &self.skill_next_attack_damage {
            if !owns(effect.source_skill_id)
                || !(1.0..=maximum).contains(&effect.damage_multiplier.value())
                || !sources.insert(effect.source_skill_id)
            {
                return Err("Invalid saved Quest next-attack Skill");
            }
        }
        let mut codes = BTreeSet::new();
        for effect in &self.skill_special_effects {
            let duration_valid = match effect.code {
                SpecialCode::DamageNullification => effect.remaining_turns.is_none(),
                _ => effect
                    .remaining_turns
                    .is_some_and(|turns| (1..=20).contains(&turns)),
            };
            if !owns(effect.source_skill_id) || !duration_valid || !codes.insert(effect.code) {
                return Err("Invalid saved Quest special Skill");
            }
        }
        Ok(())
    }
}

pub fn validate_combatant_states(snapshot: &serde_json::Value) -> Result<(), String> {
    let wave = u32::deserialize(&snapshot["resume_wave_index"])
        .ok()
        .filter(|wave| *wave != 0)
        .ok_or("Invalid saved Quest wave index")?;
    for (key, ally) in [("ally_states", true), ("enemy_states", false)] {
        let actors = snapshot[key]
            .as_array()
            .filter(|list| !list.is_empty())
            .ok_or("Missing saved Quest combatants")?;
        for actor in actors {
            let state =
                CombatantState::deserialize(&actor["state"]).map_err(|error| error.to_string())?;
            state.validate(ally, wave)?;
        }
    }
    Ok(())
}
