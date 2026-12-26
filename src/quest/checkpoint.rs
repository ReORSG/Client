//! Snapshot envelope only. State and wave-plan adapters must additionally validate
//! every common battle field and master reference before constructing a runtime.
use crate::quest::data::{F32Bits, MAX_DROP_SLOTS, U64Decimal};
use crate::quest::runtime::{PANEL_COUNT, Panel};
use crate::serialization::valid_sha256;
use crate::serialization::value::MAX_SAFE_INTEGER;
use game_logic::pseudorandom::Random;
use serde::{Deserialize, Serialize};

mod combatant_state;
mod damage_math;
mod drop_runtime;
mod encode;
mod initial_plan;
mod initial_wave;
mod inputs;
mod knockout_stats;
mod ko_ability;
mod next_wave;
mod normal_counter;
mod normal_cover;
mod normal_evasion;
mod normal_hit;
mod normal_modifiers;
mod normal_priority;
mod normal_pursuit;
mod normal_status;
mod periodic_heal;
mod placement;
mod revival;
mod rewards;
mod roster;
mod saved_party;
mod saved_stats;
mod scheduling;
mod skill_attack;
mod skill_effects;
mod skill_reactions;
mod skill_targets;
mod special_skill;
mod stats;
mod support_skill;
mod turn_update;
mod view;
mod wave_actions;
mod wave_end;
pub(crate) mod write_journal;
pub use combatant_state::{
    RestoredCombatant, SavedNextAttack, SavedTemporarySkill, restore_combatant,
    validate_combatant_states,
};
pub use initial_plan::{InitialPlan, plan_initial_waves};
pub use initial_wave::{InitialWaveInput, prepare_initial_wave};
pub use inputs::{CalculationFingerprints, DisplayFingerprints, input_entries, raw_wave_bytes};
pub use normal_counter::{NormalCounterResult, SecondaryHitResult};
pub use normal_cover::NormalTargets;
pub use normal_hit::{NormalHitModifiers, NormalHitResult};
pub use placement::{
    Drop as PlannedDrop, EnemyIdentity, PlannedEnemy, WavePlan, validate_wave_plans,
};
pub use roster::{PlacedCombatant, RestoredRoster, restore_roster};
pub use saved_party::validate_saved_party;
pub use saved_stats::validate_saved_stats;
use scheduling::valid_individual_turn_count;
pub use scheduling::{restore_timing, validate_scheduling};
pub use skill_attack::AttackSkillHit;
pub use skill_targets::{AttackSkillTargets, SkillTargetCell};
pub use support_skill::AllySkillResult;
pub use turn_update::{PendingTurnReaction, PoisonOutcome};
pub use wave_actions::{
    ActionStep, ManualAction, NormalAction, RegisteredAction, SkillReservation,
};
pub use wave_end::{WaveEndDecision, WaveEndReadiness};

pub struct RestoredWave {
    pub wave_index: u32,
    current_turn: u64,
    pub plans: Vec<WavePlan>,
    pub controls: WaveControls,
    pub queues: crate::quest::runtime::queue::Queues,
    pub roster: RestoredRoster,
    pub drops: DropHistory,
    metadata: crate::quest::metadata::Metadata,
    ko_abilities: ko_ability::KoAbilities,
    healing_abilities: periodic_heal::HealingAbilities,
    knockout_stats: knockout_stats::KnockoutStats,
    turn_heals: Vec<periodic_heal::HealEvent>,
    action_heals: Vec<periodic_heal::HealEvent>,
    quest_id: u32,
    awaiting_wave_checkpoint: bool,
    checkpoint_basis: serde_json::Value,
    last_ally_attacker: u32,
    reserved_skills: std::collections::BTreeMap<u32, SkillReservation>,
    active_skill: Option<SkillReservation>,
    active_normal: Option<wave_actions::ActiveNormal>,
    pending_turn_reactions: Vec<(u32, turn_update::ReactionKind)>,
    combo: crate::quest::runtime::Combo,
    ending: wave_end::State,
}

impl RestoredWave {
    pub fn awaiting_checkpoint(&self) -> bool {
        self.awaiting_wave_checkpoint
    }

    /// Applies foreground time before processing an input or a speed change.
    pub fn advance_wait(&mut self, foreground_seconds: f32) -> Result<(), game_logic::Error> {
        use game_logic::model::StatusAbnormalityID;

        if !self.accepts_action_registration() {
            return Ok(());
        }
        let speed = self.controls.speed_multiplier;
        let play = self.controls.play_time_enabled;
        self.queues
            .advance_registration(foreground_seconds, speed, play)?;
        self.sync_registration_timer()?;
        for (enemy, side) in [
            (false, &mut self.roster.allies),
            (true, &mut self.roster.enemies),
        ] {
            for placed in side {
                let battle = &mut placed.battle;
                let actor = &battle.actor;
                if actor.hp.current_hp == 0.0 {
                    continue;
                }
                let coma = actor
                    .status_abnormalities
                    .iter()
                    .any(|status| status.status_id == StatusAbnormalityID::Coma);
                battle.timing.advance(
                    foreground_seconds,
                    speed,
                    play,
                    coma,
                    enemy,
                    actor.attack,
                )?;
            }
        }
        Ok(())
    }

    fn sync_registration_timer(&mut self) -> Result<(), game_logic::Error> {
        self.controls.enemy_registration_remaining_seconds =
            F32Bits::new(self.queues.enemy_registration_remaining())
                .map_err(|_| game_logic::Error::InvalidValue("enemy registration timer"))?;
        Ok(())
    }
}

/// Builds the Wave state after the caller verifies the fingerprints from the active catalog.
pub fn restore_wave(
    snapshot: &serde_json::Value,
    quest: &str,
    sources: &crate::assets::game_assets::Sources,
    ally_owner_id: u64,
    enemy_owner_id: u64,
) -> Result<RestoredWave, String> {
    restore_wave_from_snapshot(
        std::borrow::Cow::Borrowed(snapshot),
        quest,
        sources,
        ally_owner_id,
        enemy_owner_id,
    )
}

pub(crate) fn restore_wave_from_snapshot(
    snapshot: std::borrow::Cow<'_, serde_json::Value>,
    quest: &str,
    sources: &crate::assets::game_assets::Sources,
    ally_owner_id: u64,
    enemy_owner_id: u64,
) -> Result<RestoredWave, String> {
    if snapshot["schema_version"].as_u64() != Some(u64::from(SCHEMA_VERSION)) {
        return Err("Unsupported checkpoint schema; saved data was preserved".into());
    }
    let (controls, wave_index) = scheduling::validated_wave_schedule(&snapshot)?;
    let quest_id = u32::deserialize(&snapshot["quest_id"]).map_err(|error| error.to_string())?;
    let mut queues = crate::quest::runtime::queue::Queues::new(controls.panels);
    queues
        .restore_enemy_registration(controls.enemy_registration_remaining_seconds.value())
        .map_err(|error| error.to_string())?;
    let (plans, metadata, drops) = placement::restore_wave_inputs(&snapshot, quest)?;
    Ok(RestoredWave {
        wave_index,
        current_turn: 0,
        plans,
        controls,
        queues,
        roster: restore_roster(&snapshot, sources, ally_owner_id, enemy_owner_id)?,
        drops,
        metadata,
        ko_abilities: ko_ability::from_sources(sources),
        healing_abilities: periodic_heal::from_sources(sources),
        knockout_stats: knockout_stats::from_sources(sources),
        turn_heals: Vec::new(),
        action_heals: Vec::new(),
        quest_id,
        awaiting_wave_checkpoint: false,
        last_ally_attacker: u32::deserialize(&snapshot["last_ally_attacker_character_id"])
            .map_err(|error| error.to_string())?,
        checkpoint_basis: snapshot.into_owned(),
        reserved_skills: Default::default(),
        active_skill: None,
        active_normal: None,
        pending_turn_reactions: Default::default(),
        combo: Default::default(),
        ending: Default::default(),
    })
}

pub(super) const SCHEMA_VERSION: u32 = 5;
pub(super) const HELPER_FIXED_STATS_UNAVAILABLE: &str =
    "助っ人の固定能力値を復元できないため、保存済みデータを保持しました。";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QuestHelperSource {
    Friend,
    Guest,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuestHelper {
    pub source: QuestHelperSource,
    pub source_id: String,
    pub character_id: u32,
    pub position_no: u8,
}

impl QuestHelper {
    fn matches(&self, character_id: u32, position_no: u8) -> bool {
        self.character_id == character_id && self.position_no == position_no
    }

    fn validate_members(&self, party: &crate::quest::party::Snapshot) -> Result<(), &'static str> {
        if self.source_id.is_empty()
            || self.character_id == 0
            || !(2..=game_logic::formation::MAX_PARTY_SIZE).contains(&party.members.len())
            || !(1..=crate::quest::runtime::placement::BOARD_SIZE).contains(&self.position_no)
            || party
                .members
                .iter()
                .filter(|member| self.matches(member.character_id, member.position_no))
                .count()
                != 1
        {
            return Err("Invalid fixed Quest helper record");
        }
        if matches!(self.source, QuestHelperSource::Guest)
            && party.members.iter().any(|member| {
                self.matches(member.character_id, member.position_no)
                    && (member.ability_ids.iter().any(|&id| id != 0)
                        || member.follower_character_ids.iter().any(|&id| id != 0))
            })
        {
            return Err("Guest Quest helper must have empty equipment and follower slots");
        }
        Ok(())
    }
}

fn present_helper<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<QuestHelper>, D::Error> {
    QuestHelper::deserialize(deserializer).map(Some)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Checkpoint<State, WavePlan> {
    pub schema_version: u32,
    pub quest_id: u32,
    pub quest_run_id: u64,
    pub resume_wave_index: u32,
    pub quest_initial_seed: U64Decimal,
    pub prng_state: U64Decimal,
    pub formation_fingerprint_sha256: String,
    pub wave_definition_fingerprint_sha256: String,
    pub quest_definition_fingerprint_sha256: String,
    pub calculation_master_fingerprints: CalculationFingerprints,
    pub display_metadata_fingerprints: DisplayFingerprints,
    pub last_ally_attacker_character_id: u32,
    pub current_turn: u64,
    pub party_snapshot: crate::quest::party::Snapshot,
    #[serde(
        default,
        deserialize_with = "present_helper",
        skip_serializing_if = "Option::is_none"
    )]
    pub quest_helper: Option<QuestHelper>,
    pub party_revision: u64,
    pub ally_states: Vec<Combatant<State>>,
    pub enemy_states: Vec<Combatant<State>>,
    pub wave_plans: Vec<WavePlan>,
    pub ally_hit_combo: u8,
    pub action_queue: Vec<serde_json::Value>,
    pub skill_queue: Vec<serde_json::Value>,
    pub reserved_actions: Vec<serde_json::Value>,
    pub quest_auto_mode: AutoMode,
    pub quest_speed_multiplier: u8,
    pub enemy_registration_remaining_seconds: F32Bits,
    pub play_time_enabled: bool,
    pub panel_slots: [PanelSlot; crate::quest::runtime::PANEL_COUNT],
    pub opening_abilities_applied: bool,
    pub drop_results: Vec<DropResult>,
    pub drop_slot_count: u8,
    pub drop_evaluated_enemies: Vec<EvaluatedEnemy>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Combatant<State> {
    pub character_instance_id: u32,
    pub character_id: u32,
    pub formation_slot_id: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occupied_slots: Option<Vec<u8>>,
    pub state: State,
}
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AutoMode {
    Manual,
    Auto,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PanelSlot {
    pub index: u8,
    pub effect: PanelEffect,
}

fn panels_in_order(panels: &[PanelSlot; crate::quest::runtime::PANEL_COUNT]) -> bool {
    panels
        .iter()
        .enumerate()
        .all(|(index, panel)| usize::from(panel.index) == index)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub enum PanelEffect {
    #[serde(rename = "")]
    None,
    #[serde(rename = "skill_gauge_up")]
    SkillGaugeUp,
    #[serde(rename = "normal_attack_damage_1_5")]
    NormalAttackDamageOneAndHalf,
    #[serde(rename = "normal_attack_damage_2_0")]
    NormalAttackDamageDouble,
}

impl PanelSlot {
    fn runtime_panel(self) -> Panel {
        match self.effect {
            PanelEffect::None => Panel::None,
            PanelEffect::SkillGaugeUp => Panel::SkillGaugeUp,
            PanelEffect::NormalAttackDamageOneAndHalf => Panel::DamageOneAndHalf,
            PanelEffect::NormalAttackDamageDouble => Panel::DamageDouble,
        }
    }
}

/// Wave controls are assigned directly from the checkpoint before battle input is enabled.
pub struct WaveControls {
    pub random: Random,
    pub panels: [Panel; PANEL_COUNT],
    pub auto_mode: AutoMode,
    pub speed_multiplier: u8,
    pub enemy_registration_remaining_seconds: F32Bits,
    pub play_time_enabled: bool,
}

#[derive(Deserialize)]
struct SavedWaveControls {
    prng_state: U64Decimal,
    panel_slots: [PanelSlot; PANEL_COUNT],
    quest_auto_mode: AutoMode,
    quest_speed_multiplier: u8,
    enemy_registration_remaining_seconds: F32Bits,
    play_time_enabled: bool,
}

pub fn restore_wave_controls(snapshot: &serde_json::Value) -> Result<WaveControls, &'static str> {
    let error = "Invalid saved Quest Wave controls";
    let saved = SavedWaveControls::deserialize(snapshot).map_err(|_| error)?;
    if !panels_in_order(&saved.panel_slots)
        || !matches!(saved.quest_speed_multiplier, 1 | 2 | 4)
        || saved.enemy_registration_remaining_seconds.value() < 0.0
    {
        return Err(error);
    }
    Ok(WaveControls {
        random: Random::from_state(saved.prng_state.0),
        panels: saved.panel_slots.map(PanelSlot::runtime_panel),
        auto_mode: saved.quest_auto_mode,
        speed_multiplier: saved.quest_speed_multiplier,
        enemy_registration_remaining_seconds: saved.enemy_registration_remaining_seconds,
        play_time_enabled: saved.play_time_enabled,
    })
}
#[derive(Clone, Deserialize, Serialize)]
pub struct DropHistory {
    pub drop_slot_count: usize,
    pub drop_results: Vec<DropResult>,
    pub drop_evaluated_enemies: Vec<EvaluatedEnemy>,
}

pub(super) fn validate_drop_carryover(
    previous: &serde_json::Value,
    next: &serde_json::Value,
) -> Result<(), &'static str> {
    let invalid = "Questの確定済みドロップ記録が以前の保存内容と一致しません";
    let previous_wave = u32::deserialize(&previous["resume_wave_index"]).map_err(|_| invalid)?;
    let previous = DropHistory::deserialize(previous).map_err(|_| invalid)?;
    let next = DropHistory::deserialize(next).map_err(|_| invalid)?;
    if !next.drop_results.starts_with(&previous.drop_results)
        || !next
            .drop_evaluated_enemies
            .starts_with(&previous.drop_evaluated_enemies)
    {
        return Err(invalid);
    }
    if next.drop_results[previous.drop_results.len()..]
        .iter()
        .any(|drop| drop.wave_index < previous_wave)
        || next.drop_evaluated_enemies[previous.drop_evaluated_enemies.len()..]
            .iter()
            .any(|enemy| enemy.wave_index < previous_wave)
    {
        return Err(invalid);
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DropResult {
    pub wave_index: u32,
    pub enemy_position: u8,
    pub item_id: u32,
    pub count: u64,
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub struct EvaluatedEnemy {
    pub wave_index: u32,
    pub enemy_position: u8,
}

impl<State, WavePlan> Checkpoint<State, WavePlan> {
    pub fn validate_envelope(&self) -> Result<(), String> {
        self.party_snapshot.validate_structure_with_helper(
            self.quest_helper.as_ref().map(|helper| helper.position_no),
        )?;
        if let Some(helper) = &self.quest_helper {
            helper.validate_members(&self.party_snapshot)?;
        }
        if !(1..=crate::quest::party::MAX_REVISION).contains(&self.party_revision)
            || self.party_snapshot.members.len() != self.ally_states.len()
            || self.party_snapshot.members.iter().any(|member| {
                self.ally_states
                    .iter()
                    .filter(|actor| {
                        actor.character_id == member.character_id
                            && actor.formation_slot_id == member.position_no
                    })
                    .count()
                    != 1
            })
        {
            return Err("checkpoint party/state mismatch".into());
        }
        if self.schema_version != SCHEMA_VERSION
            || !(1..=MAX_SAFE_INTEGER).contains(&self.quest_run_id)
            || self.resume_wave_index == 0
            || self.resume_wave_index as usize > self.wave_plans.len()
            || self.ally_states.is_empty()
            || self.ally_states.len() > game_logic::formation::MAX_PARTY_SIZE
            || self.enemy_states.is_empty()
            || self.enemy_states.len() > usize::from(crate::quest::runtime::placement::BOARD_SIZE)
        {
            return Err("invalid checkpoint identity or combatant count".into());
        }
        if !self.action_queue.is_empty()
            || !self.skill_queue.is_empty()
            || !self.reserved_actions.is_empty()
            || self.ally_hit_combo != 0
            || self.current_turn != 0
            || !self.opening_abilities_applied
            || !matches!(self.quest_speed_multiplier, 1 | 2 | 4)
            || self.enemy_registration_remaining_seconds.value() < 0.0
        {
            return Err("checkpoint is not a saved wave-start boundary".into());
        }
        for hash in [
            &self.formation_fingerprint_sha256,
            &self.wave_definition_fingerprint_sha256,
            &self.quest_definition_fingerprint_sha256,
        ] {
            if !valid_sha256(hash) {
                return Err("invalid input fingerprint".into());
            }
        }
        if !self.calculation_master_fingerprints.valid()
            || !self.display_metadata_fingerprints.valid()
        {
            return Err("invalid input fingerprint".into());
        }
        let id = self.last_ally_attacker_character_id;
        if id != 0 && {
            let count = self
                .party_snapshot
                .members
                .iter()
                .filter(|member| member.character_id == id)
                .count();
            count != 1
        } {
            return Err("invalid last ally attacker".into());
        }
        if !panels_in_order(&self.panel_slots) {
            return Err("invalid panel order".into());
        }
        self.validate_drops()?;
        let mut instances = std::collections::BTreeSet::new();
        for side in [&self.ally_states, &self.enemy_states] {
            let mut occupied = std::collections::BTreeSet::new();
            for actor in side {
                if actor.character_instance_id == 0
                    || !instances.insert(actor.character_instance_id)
                {
                    return Err("invalid or duplicate combatant instance".into());
                }
                let slots = actor
                    .occupied_slots
                    .as_deref()
                    .unwrap_or_else(|| std::slice::from_ref(&actor.formation_slot_id));
                if !slots.contains(&actor.formation_slot_id)
                    || slots.iter().any(|slot| {
                        !(1..=crate::quest::runtime::placement::BOARD_SIZE).contains(slot)
                            || !occupied.insert(*slot)
                    })
                {
                    return Err("invalid checkpoint occupancy".into());
                }
            }
        }
        Ok(())
    }
    pub fn validate_party(
        &self,
        sources: &crate::assets::game_assets::Sources,
        ability_ids: impl Fn(&State) -> Vec<u32>,
    ) -> Result<(), String> {
        self.validate_envelope()?;
        self.party_snapshot.validate_with_helper(
            sources,
            self.quest_helper.as_ref().map(|helper| helper.position_no),
        )?;
        self.party_snapshot
            .validate_quest_attribute(self.quest_id, sources)?;
        for member in &self.party_snapshot.members {
            let actor = self
                .ally_states
                .iter()
                .find(|actor| {
                    actor.character_id == member.character_id
                        && actor.formation_slot_id == member.position_no
                })
                .ok_or("missing party combatant")?;
            let expected = member.ability_ids.iter().copied().filter(|id| *id != 0);
            if !ability_ids(&actor.state).into_iter().eq(expected) {
                return Err("checkpoint Ability state/slot order mismatch".into());
            }
        }
        Ok(())
    }
    fn validate_drops(&self) -> Result<(), String> {
        validate_drop_history_bounds(
            self.resume_wave_index,
            usize::from(self.drop_slot_count),
            &self.drop_evaluated_enemies,
            &self.drop_results,
        )
        .map_err(str::to_owned)
    }
}

fn validate_drop_history_bounds(
    wave: u32,
    slot_count: usize,
    evaluated_enemies: &[EvaluatedEnemy],
    drops: &[DropResult],
) -> Result<(), &'static str> {
    if drops.len() > MAX_DROP_SLOTS || drops.len() != slot_count {
        return Err("invalid checkpoint drop state");
    }
    let mut evaluated = std::collections::BTreeSet::new();
    for enemy in evaluated_enemies {
        if enemy.wave_index == 0
            || enemy.wave_index > wave
            || !(1..=crate::quest::runtime::placement::BOARD_SIZE).contains(&enemy.enemy_position)
            || !evaluated.insert(enemy)
        {
            return Err("invalid evaluated enemy");
        }
    }
    for drop in drops {
        if drop.item_id == 0
            || !(1..=super::data::MAX_OFFLINE_AMOUNT).contains(&drop.count)
            || !evaluated.contains(&EvaluatedEnemy {
                wave_index: drop.wave_index,
                enemy_position: drop.enemy_position,
            })
        {
            return Err("drop has no evaluated enemy");
        }
    }
    Ok(())
}
