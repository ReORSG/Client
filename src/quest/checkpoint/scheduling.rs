use super::{
    CalculationFingerprints, DisplayFingerprints, SCHEMA_VERSION, WaveControls,
    restore_wave_controls, valid_sha256,
};
use crate::quest::data::{F32Bits, U64Decimal};
use serde::Deserialize;

fn validate_wave_start(snapshot: &serde_json::Value) -> Result<WaveControls, &'static str> {
    let invalid = "Invalid Quest checkpoint Wave-start boundary; saved data was preserved";
    const KEYS: &[&str] = &[
        "schema_version",
        "quest_id",
        "quest_run_id",
        "resume_wave_index",
        "quest_initial_seed",
        "prng_state",
        "formation_fingerprint_sha256",
        "wave_definition_fingerprint_sha256",
        "quest_definition_fingerprint_sha256",
        "calculation_master_fingerprints",
        "display_metadata_fingerprints",
        "last_ally_attacker_character_id",
        "current_turn",
        "party_snapshot",
        "party_revision",
        "ally_states",
        "enemy_states",
        "wave_plans",
        "ally_hit_combo",
        "action_queue",
        "skill_queue",
        "reserved_actions",
        "quest_auto_mode",
        "quest_speed_multiplier",
        "enemy_registration_remaining_seconds",
        "play_time_enabled",
        "panel_slots",
        "opening_abilities_applied",
        "drop_results",
        "drop_slot_count",
        "drop_evaluated_enemies",
    ];
    if snapshot.as_object().is_none_or(|root| {
        root.len() != KEYS.len() + usize::from(root.contains_key("quest_helper"))
            || KEYS.iter().any(|key| !root.contains_key(*key))
    }) || snapshot["schema_version"].as_u64() != Some(u64::from(SCHEMA_VERSION))
    {
        return Err(invalid);
    }
    if snapshot["quest_id"]
        .as_u64()
        .is_none_or(|id| u32::try_from(id).is_err())
        || snapshot["resume_wave_index"]
            .as_u64()
            .is_none_or(|index| index == 0 || u32::try_from(index).is_err())
        || snapshot["opening_abilities_applied"].as_bool() != Some(true)
        || snapshot["ally_hit_combo"].as_u64() != Some(0)
        || ["action_queue", "skill_queue", "reserved_actions"]
            .iter()
            .any(|key| !snapshot[key].as_array().is_some_and(Vec::is_empty))
    {
        return Err(invalid);
    }
    let party = crate::quest::party::Snapshot::deserialize(&snapshot["party_snapshot"])
        .map_err(|_| invalid)?;
    if let Some(record) = snapshot.get("quest_helper") {
        let helper = super::QuestHelper::deserialize(record).map_err(|_| invalid)?;
        helper.validate_members(&party).map_err(|_| invalid)?;
        party
            .validate_structure_with_helper(Some(helper.position_no))
            .map_err(|_| invalid)?;
        let allies = snapshot["ally_states"].as_array().ok_or(invalid)?;
        if allies.len() != party.members.len()
            || party.members.iter().any(|member| {
                allies
                    .iter()
                    .filter(|actor| {
                        actor["character_id"].as_u64() == Some(u64::from(member.character_id))
                            && actor["formation_slot_id"].as_u64()
                                == Some(u64::from(member.position_no))
                    })
                    .count()
                    != 1
            })
        {
            return Err(invalid);
        }
    } else {
        party.validate_structure().map_err(|_| invalid)?;
    }
    U64Decimal::deserialize(&snapshot["quest_initial_seed"]).map_err(|_| invalid)?;
    for key in [
        "formation_fingerprint_sha256",
        "wave_definition_fingerprint_sha256",
        "quest_definition_fingerprint_sha256",
    ] {
        if !snapshot[key].as_str().is_some_and(valid_sha256) {
            return Err(invalid);
        }
    }
    restore_wave_controls(snapshot)
}

#[derive(Deserialize)]
struct SavedTiming {
    speed_base: u8,
    speed_current: u8,
    order_score: F32Bits,
    remaining_wait_seconds: F32Bits,
    remaining_wait_max_seconds: F32Bits,
    act_time_enabled: bool,
}

pub fn restore_timing(
    state: &serde_json::Value,
) -> Result<crate::quest::runtime::order::Timing, &'static str> {
    let invalid = "Invalid saved Quest combatant timing";
    let saved = SavedTiming::deserialize(state).map_err(|_| invalid)?;
    let mut timing =
        crate::quest::runtime::order::Timing::new(saved.speed_base, saved.speed_current)
            .map_err(|_| invalid)?;
    let remaining = saved.remaining_wait_seconds.value();
    let maximum = saved.remaining_wait_max_seconds.value();
    if !valid_wait_bounds(remaining, maximum) {
        return Err(invalid);
    }
    timing.remaining = remaining;
    timing.maximum = maximum;
    timing.score = saved.order_score.value();
    timing.enabled = saved.act_time_enabled;
    Ok(timing)
}

/// Validate the scheduling wire contract without inventing defaults for older Schema 4 data.
/// Full state/master adapters must also check HP against resolved maximum HP and effect references.
pub fn validate_scheduling(snapshot: &serde_json::Value) -> Result<(), &'static str> {
    let (_, wave) = validated_wave_schedule(snapshot)?;
    let history =
        super::DropHistory::deserialize(snapshot).map_err(|_| "invalid checkpoint drop history")?;
    super::validate_drop_history_bounds(
        wave,
        history.drop_slot_count,
        &history.drop_evaluated_enemies,
        &history.drop_results,
    )
}

pub(super) fn validated_wave_schedule(
    snapshot: &serde_json::Value,
) -> Result<(WaveControls, u32), &'static str> {
    let controls = validate_wave_start(snapshot)?;
    let error = "Quest保存データの行動順・HP形式が不正です。保存データを保持しました。";
    let float = |value: &serde_json::Value| {
        F32Bits::deserialize(value)
            .map(F32Bits::value)
            .map_err(|_| error)
    };
    if snapshot["current_turn"].as_u64() != Some(0) {
        return Err(error);
    }
    let calculation: CalculationFingerprints =
        CalculationFingerprints::deserialize(&snapshot["calculation_master_fingerprints"])
            .map_err(|_| error)?;
    let display: DisplayFingerprints =
        DisplayFingerprints::deserialize(&snapshot["display_metadata_fingerprints"])
            .map_err(|_| error)?;
    if !calculation.valid() || !display.valid() {
        return Err(error);
    }
    let attacker = snapshot
        .get("last_ally_attacker_character_id")
        .ok_or(error)?;
    let id = attacker
        .as_u64()
        .filter(|id| u32::try_from(*id).is_ok())
        .ok_or(error)?;
    if id != 0 {
        for roster in [
            &snapshot["party_snapshot"]["members"],
            &snapshot["ally_states"],
        ] {
            let count = roster
                .as_array()
                .ok_or(error)?
                .iter()
                .filter(|actor| actor["character_id"].as_u64() == Some(id))
                .count();
            if count != 1 {
                return Err(error);
            }
        }
    }
    let wave = u32::deserialize(&snapshot["resume_wave_index"]).map_err(|_| error)?;
    for (side, ally) in [("ally_states", true), ("enemy_states", false)] {
        let actors = snapshot[side]
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or(error)?;
        for actor in actors {
            let state = &actor["state"];
            restore_timing(state)?;
            let turn_count =
                u32::deserialize(&state["individual_turn_count"]).map_err(|_| error)?;
            if float(&state["hp"])? < 0.0 || !valid_individual_turn_count(turn_count, ally, wave) {
                return Err(error);
            }
        }
    }
    Ok((controls, wave))
}

pub(super) fn valid_individual_turn_count(count: u32, ally: bool, wave: u32) -> bool {
    count == 0 || (ally && wave > 1)
}

pub(super) fn valid_wait_bounds(remaining: f32, maximum: f32) -> bool {
    remaining >= 0.0 && remaining <= maximum
}
