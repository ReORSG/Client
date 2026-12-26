use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn local_operation_session(method: &str, input: &str) -> String {
    let result = crate::serialization::json::parse_value(input)
        .map_err(|_| "Invalid operation session input")
        .and_then(|args| crate::quest::operation_session::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn clear_acknowledged_story_recovery(state: &str, generation: &str) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|mut economy| {
        let generation = crate::serialization::json::parse(generation)?;
        Ok(
            if crate::quest::progress::clear_acknowledged_story_recovery(&mut economy, generation) {
                economy
            } else {
                serde_json::Value::Null
            },
        )
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn finish_offline_story_quest_return(
    state: &str,
    generation: &str,
    run: &str,
    quest_id: u32,
) -> String {
    let result = (|| {
        let mut economy = crate::serialization::json::parse_value(state)?;
        let generation = crate::serialization::json::parse(generation)?;
        let run = crate::serialization::json::parse(run)?;
        let changed = crate::quest::progress::finish_story_quest_return(
            &mut economy,
            generation,
            run,
            quest_id,
        );
        Ok(if changed {
            economy
        } else {
            serde_json::Value::Null
        })
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn renew_offline_story_viewing(
    state: &str,
    previous: &str,
    target: &str,
    expected_completed: Option<bool>,
) -> String {
    let result = (|| {
        let mut economy = crate::serialization::json::parse_value(state)?;
        let target = crate::serialization::json::parse(target)?;
        let completed = crate::quest::progress::renew_story_viewing_request_for_phase(
            &mut economy,
            previous,
            target,
            expected_completed,
        )?;
        Ok(serde_json::json!({"state":economy,"completed":completed}))
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn bind_story_checkpoint_candidate(
    state: &str,
    generation: &str,
    party_id: &str,
    snapshot: &str,
) -> String {
    let result = (|| {
        let mut economy = crate::serialization::json::parse_value(state)?;
        let generation = crate::serialization::json::parse(generation)?;
        let party_id = crate::serialization::json::parse(party_id)?;
        let snapshot = crate::serialization::json::parse_value(snapshot)?;
        let changed = crate::quest::progress::bind_story_viewing_checkpoint(
            &mut economy,
            generation,
            party_id,
            &snapshot,
        )?;
        Ok(if changed {
            economy
        } else {
            serde_json::Value::Null
        })
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn finalize_committed_quest_party(
    state: &str,
    generation: &str,
    party_id: &str,
    snapshot: &str,
) -> String {
    let result = (|| {
        let generation = crate::serialization::json::parse(generation)?;
        let party_id: u32 = crate::serialization::json::parse(party_id)?;
        crate::quest::progress::finalize_committed_quest_party(
            crate::serialization::json::parse_value(state)?,
            generation,
            party_id,
            snapshot,
        )
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn cancel_offline_story_viewing(
    state: &str,
    target: &str,
    has_durable_snapshot: bool,
) -> String {
    let result = (|| {
        let mut economy = crate::serialization::json::parse_value(state)?;
        let target = crate::serialization::json::parse(target)?;
        crate::quest::progress::cancel_completed_story_viewing(
            &mut economy,
            &target,
            has_durable_snapshot,
        )?;
        Ok(economy)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn quest_continue_quote(state: &str, quest_id: &str) -> String {
    let result = (|| {
        let state = crate::serialization::json::parse_value(state)?;
        let quest_id = crate::serialization::json::parse_value(quest_id)?;
        crate::quest::storage::read_continue_quote(&state, &quest_id)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn quest_recovery_precedes_story(state: &str) -> String {
    let result = crate::serialization::json::parse_value(state)
        .and_then(|state| crate::quest::storage::recovery_precedes_story(&state))
        .map(serde_json::Value::Bool);
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn read_home_story_recovery(state: &str, generation: u64, save_present: bool) -> String {
    use crate::quest::{party_equipment, progress, storage};
    let result = crate::serialization::json::parse_value(state).and_then(|economy| {
        if save_present && storage::recovery_precedes_story(&economy)? {
            return Ok(serde_json::json!({"kind":"quest"}));
        }
        if let Err(error) = party_equipment::require_settled_edit(&economy) {
            return Ok(serde_json::json!({"kind":"party_edit_pending","error":error}));
        }
        progress::inspect_story_viewing_recovery(&economy, generation)
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn read_offline_story_recovery(state: &str, generation: &str) -> String {
    let result = (|| {
        let economy = crate::serialization::json::parse_value(state)?;
        let generation = crate::serialization::json::parse(generation)?;
        crate::quest::progress::inspect_story_viewing_recovery(&economy, generation)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn read_offline_story_viewing_target(state: &str, generation: &str) -> String {
    let result = (|| {
        let economy = crate::serialization::json::parse_value(state)?;
        let generation = crate::serialization::json::parse(generation)?;
        let mut recovery = crate::quest::progress::story_viewing_recovery(&economy, generation)?;
        if recovery["completed"] == false {
            use crate::assets::browser_policy::{STORY_ENTRY_FILENAME, STORY_INDEX};
            recovery["launch"] = serde_json::json!({
                "basename":STORY_ENTRY_FILENAME,
                "sid":recovery["target"]["sid"],
                "story_index":STORY_INDEX,
            });
        }
        Ok::<_, String>(recovery)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn update_offline_story_viewing(state: &str, target: &str, completed: bool) -> String {
    use crate::quest::progress::{begin_story_viewing, complete_story_viewing};
    let result = (|| {
        let mut economy = crate::serialization::json::parse_value(state)?;
        let target = crate::serialization::json::parse(target)?;
        if completed {
            complete_story_viewing(&mut economy, &target)?;
        } else {
            begin_story_viewing(&mut economy, target)?;
        }
        Ok(economy)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn validate_offline_progress(state: &str) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|economy| {
        let progress = crate::quest::progress::ProgressStatus::from_economy(&economy)?;
        if progress.ownership_mode.is_none() {
            crate::quest::deletion::validate_progress_reset(&economy)?;
        }
        crate::quest::storage::quest_clear_flags(&economy)?;
        crate::quest::storage::story_read_flags(&economy)?;
        crate::quest::storage::validate_quest_entry_record(&economy)?;
        Ok(serde_json::Value::Null)
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn offline_loading_sprite(state: &str) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|economy| {
        let progress = crate::quest::progress::ProgressStatus::from_economy(&economy)?;
        let selection = if progress.story_part_unlocks.reloaded { progress.loading_sprite_selection } else { None };
        let selected = selection.or_else(|| progress.story_part_unlocks.loading_sprite());
        Ok(serde_json::json!({"filename":selected.map(|sprite| sprite.filename()),
            "manual_allowed":progress.story_part_unlocks.reloaded,"selection":progress.loading_sprite_selection}))
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn set_offline_loading_sprite(state: &str, selection: &str) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|mut economy| {
        let progress = crate::quest::progress::ProgressStatus::from_economy(&economy)?;
        if !progress.story_part_unlocks.reloaded {
            return Err("Loading sprite selection is locked".into());
        }
        let selected: Option<crate::quest::progress::LoadingSprite> =
            crate::serialization::json::parse(selection)?;
        economy["loading_sprite_selection"] = serde_json::json!(selected);
        Ok(economy)
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn validate_initial_party_journal(state: &str) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|economy| {
        crate::quest::party_storage::verify_initial_party_journal(
            &economy,
            &economy["initial_party_pending"],
        )?;
        Ok(serde_json::Value::Null)
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn enable_offline_story_unlock(state: &str, has_active_quest: bool) -> String {
    let result = crate::serialization::json::parse_value(state).and_then(|mut economy| {
        let already_unlocked = economy["story_unlock_all"] == true;
        // The browser owns the Quest Run lock throughout this transaction.
        crate::quest::progress::enable_story_unlock_all(&mut economy, has_active_quest)?;
        Ok(if already_unlocked {
            serde_json::Value::Null
        } else {
            economy
        })
    });
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn offline_gacha_seed(time: &str, player: &str) -> String {
    crate::serialization::value::response(crate::quest::gacha_storage::seed(
        &serde_json::Value::String(time.into()),
        &serde_json::Value::String(player.into()),
    ))
}

#[wasm_bindgen]
pub fn local_deletion(method: &str, input: &str) -> String {
    let result = serde_json::from_str::<serde_json::Value>(input)
        .map_err(|_| "Invalid deletion input")
        .and_then(|a| {
            use crate::quest::deletion as d;
            match method {
                "initial" => Ok(d::initial_control()),
                "options" => Ok(d::options()),
                "checkpointOnly" => Ok(serde_json::json!(d::checkpoint_only(&a[0]))),
                "clearedInventory" => d::cleared_inventory(&a[0]),
                "resetInventory" => d::reset_inventory(&a[0], &a[1]),
                "progressResetSelection" => Ok(d::progress_reset_selection()),
                "historyCheckpointIdentity" => d::history_checkpoint_identity(
                    a[0].as_str().ok_or("Invalid history checkpoint")?,
                ),
                "guard" => d::guard(&a[0], &a[1]),
                "category" => {
                    d::file_category(a[0].as_str().ok_or("Invalid deletion path")?, &a[1])
                }
                "prepare" => {
                    d::prepare_with_ownership_reset(&a[0], &a[1], &a[2], &a[3], &a[4], &a[5])
                }
                "commit" => d::commit(a[0].clone(), a[1].clone(), &a[2], &a[3]),
                "resume" => d::resume_with_economy(&a[0], &a[1], &a[2]),
                "progress" => {
                    d::progress(a[0].clone(), a[1].as_str().ok_or("Invalid completed path")?)
                }
                "finish" => d::finish(a[0].clone()),
                _ => Err("Unknown deletion operation"),
            }
        });
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn quest_recovery_action(action: &str, input: &str) -> String {
    use serde_json::Value;
    let result = (|| {
        let (recovery, observed_digest, expected_digest): (Value, Option<String>, Value) =
            crate::serialization::json::parse(input)?;
        Ok::<_, String>(crate::quest::storage::recovery_action(
            action,
            &recovery,
            observed_digest.as_deref(),
            &expected_digest,
        )?)
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn quest_storage(state: &str, operation: &str, args: &str) -> String {
    if operation == "recordStoryRead" {
        return crate::serialization::value::response(Err(
            "ストーリーの既読フラグは閲覧復旧記録と同時に保存してください。",
        ));
    }
    let result = crate::serialization::json::parse_value(state)
        .and_then(|state| crate::serialization::json::parse_value(args).map(|args| (state, args)))
        .map_err(|_| "不正なQuest保存データです".to_owned())
        .and_then(|(state, args)| {
            let mut story_restriction = None;
            if operation == "questAdmissionRestriction" {
                crate::quest::progress::check_story_quest_admission(&state, &args[0])?;
                let clock_only = args.as_array().is_some_and(|args| {
                    args.len() == 3
                        && args[2].as_object().is_some_and(|fields| {
                            fields.len() == 2
                                && fields.contains_key("wall")
                                && fields.contains_key("monotonic")
                        })
                });
                if let Some(party_id) = args.get(2).filter(|_| !clock_only) {
                    story_restriction = crate::quest::progress::check_story_sortie_selection(
                        &state, &args[0], party_id, &args[3], &args[4],
                    )?;
                }
            }
            let mut result = crate::quest::storage::apply(state, operation, &args)?;
            if result["answer"].is_null()
                && let Some(restriction) = story_restriction
            {
                result["answer"] = serde_json::json!(restriction);
            }
            let economy = &result["state"];
            // The browser's reward calculators use this answer to omit fixed clear rewards.
            if operation == "questCleared" && crate::quest::progress::has_progress_fields(economy) {
                let quest_id = args[0]
                    .as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .ok_or("Invalid Quest ID")?;
                let eligible =
                    crate::quest::progress::fixed_clear_reward_eligible(economy, quest_id)?;
                result["answer"] = serde_json::Value::Bool(!eligible);
            }
            // Defeat stays recoverable and may become a Continue, so keep its context pending.
            let defeated = match operation {
                "finalizeDefeat" => Some(&result["answer"]),
                "recovery" if result["answer"]["kind"] == "defeat_confirmation" => {
                    Some(&result["answer"]["result"])
                }
                _ => None,
            };
            if let Some(defeated) = defeated
                && let Some(run_id) = defeated["quest_run_id"].as_u64()
                && let Some(context) = crate::quest::progress::story_quest_return(
                    &result["state"],
                    run_id,
                    &defeated["quest_id"],
                )
            {
                if operation == "recovery" {
                    result["answer"]["result"]["return_context"] = context;
                } else {
                    result["answer"]["return_context"] = context;
                }
            }
            Ok(result)
        });
    if let Err(error) = &result
        && error == crate::quest::storage::UNSUPPORTED_CHECKPOINT_SCHEMA
    {
        return serde_json::json!({"ok": false, "kind": "unsupported", "error": error}).to_string();
    }
    if matches!(operation, "gachaPreflight" | "commitGacha")
        && let Err(error) = &result
        && let Some(code) = crate::quest::gacha_error_code(error)
    {
        return serde_json::json!({"ok": false, "error": error, "code": code}).to_string();
    }
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn character_display_selections(input: &str) -> String {
    let result = crate::quest::character_display::Selections::parse(input)
        .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string()));
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn enemy_display_selections(input: &str) -> String {
    let result = crate::quest::enemy_display::Selections::parse(input)
        .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string()));
    crate::platform::response(result)
}

#[wasm_bindgen]
pub fn quest_start_settings(input: &str, strict: bool) -> String {
    crate::serialization::value::response(crate::quest::start_settings::parse(input, strict))
}

#[wasm_bindgen]
pub fn quest_party_edit(input: &str, check_only: bool) -> String {
    let result = serde_json::from_str::<serde_json::Value>(input)
        .map_err(|_| "編成データが不正です。")
        .and_then(|a| {
            if check_only {
                crate::quest::party_storage::revision(&a[2]).map(|_| serde_json::Value::Null)
            } else {
                crate::quest::party_storage::candidate(&a[0], &a[1], &a[2])
            }
        });
    if result
        .as_ref()
        .is_err_and(|error| *error == crate::quest::party_storage::REVISION_CONFLICT)
    {
        return serde_json::json!({"ok":false,"code":"QUEST_PARTY_CONFLICT",
            "error":crate::quest::party_storage::REVISION_CONFLICT})
        .to_string();
    }
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn quest_party_members_edit(input: &str) -> String {
    use crate::quest::party_storage::{LAST_PARTY_MEMBER, edit_members};
    match edit_members(input) {
        Err(error) if error == LAST_PARTY_MEMBER => {
            serde_json::json!({"ok":false,"error":error,"code":"QUEST_PARTY_LAST_MEMBER"})
                .to_string()
        }
        result => crate::platform::response(result),
    }
}
