use reorsg_client::quest::storage::apply;
use serde_json::{Value, json};

#[test]
fn party_edits_require_the_current_revision() {
    use reorsg_client::quest::party_storage::{candidate, cycle_party};
    let parties = [1, 2, 3, 4, 5, 6, 7, 8];
    assert_eq!(cycle_party(&parties, 8, 1), Some(1));
    assert_eq!(cycle_party(&parties, 1, -1), Some(8));
    assert_eq!(cycle_party(&parties, 0, 1), None);
    let created = candidate(&Value::Null, &json!({"formation_id":7}), &json!(0)).unwrap();
    assert_eq!(created["revision"], 1);
    assert_eq!(created["schema_version"], 3);
    assert!(candidate(&created, &json!({}), &json!(0)).is_err());
    assert!(candidate(&Value::Null, &json!({}), &json!(1)).is_err());
    assert_eq!(
        candidate(&created, &json!({"formation_id":8}), &json!(1)).unwrap()["revision"],
        2
    );
}

#[test]
fn changing_formation_keeps_valid_slots_and_relocates_helper_then_members() {
    use reorsg_client::quest::party_storage::edit_members;
    let members = json!([
        {"owned_instance_id":3,"character_id":1003,"position_no":9,"ability_ids":[30,0]},
        {"owned_instance_id":1,"character_id":1001,"position_no":4,"ability_ids":[10,0]},
        {"owned_instance_id":2,"character_id":1002,"position_no":6,"ability_ids":[20,0]},
        {"owned_instance_id":0,"character_id":9909999,"position_no":8,"ability_ids":[0,0]}
    ]);
    let change = |members: &Value, positions: &[u8]| {
        edit_members(
            &json!([{"formation_id":1,"members":members},
            {"type":"formation","id":2}, positions])
            .to_string(),
        )
    };
    let edited = change(&members, &[7, 4, 3, 2, 1]).unwrap();
    let mut expected = members.clone();
    for (index, position) in [3, 4, 2, 1].into_iter().enumerate() {
        expected[index]["position_no"] = json!(position);
    }
    assert_eq!(edited, json!({"formation_id":2,"members":expected}));
    assert!(change(&members, &[1, 2, 4]).is_err());
    let owned_only = json!([members[0], members[1], members[2]]);
    let edited = change(&owned_only, &[7, 4, 3, 2, 1]).unwrap();
    assert_eq!(edited["members"][0]["position_no"], 2);
    assert_eq!(edited["members"][1]["position_no"], 4);
    assert_eq!(edited["members"][2]["position_no"], 1);
}

#[test]
fn rewards_commit_once_and_acknowledgment_gates_next_run() {
    assert!(apply(Value::Null, "allocateRun", &json!([])).is_err());
    let initialized = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{},"applied_runs":[],"next_run_id":1,"offline_balance_revision":0,
        "balances":{"1":1,"4":9007199254740990u64},"episode_pt_by_character_id":{},"results":{},
        "kuu_access":null,"quest_entry_pending":null});
    let capacity = json!([{"item_amounts":{"4":1},"episode_pt_by_character_id":{"1001":100}}]);
    let excess = json!([{"item_amounts":{"4":2},"episode_pt_by_character_id":{"1001":100}}]);
    assert_eq!(
        apply(initialized.clone(), "allocateRun", &excess).unwrap(),
        json!({"capacity_failure":{"reason":"item_limit","id":4,"additional_capacity":1}})
    );
    let mut state = apply(initialized, "allocateRun", &capacity).unwrap()["state"].clone();
    assert_eq!(state["next_run_id"], 2);
    let actor = json!({"character_id":1001,"state":{"hp":"3f000000","remaining_wait_seconds":"00000000",
        "remaining_wait_max_seconds":"3f800000","speed_base":3,"speed_current":3,
        "order_score":"00000000","act_time_enabled":true,"individual_turn_count":0}});
    let hash = "a".repeat(64);
    let snapshot = json!({"quest_run_id":1,"schema_version":5,"quest_id":23,"resume_wave_index":1,
        "quest_initial_seed":"0","prng_state":"18446744073709551615",
        "formation_fingerprint_sha256":hash,"wave_definition_fingerprint_sha256":hash,
        "quest_definition_fingerprint_sha256":hash,
        "action_queue":[],"skill_queue":[],"reserved_actions":[],
        "opening_abilities_applied":true,"ally_hit_combo":0,
        "quest_auto_mode":"manual","quest_speed_multiplier":1,
        "panel_slots":[
            {"index":0,"effect":""},{"index":1,"effect":"skill_gauge_up"},
            {"index":2,"effect":"normal_attack_damage_1_5"},
            {"index":3,"effect":"normal_attack_damage_2_0"},{"index":4,"effect":""}
        ],
        "current_turn":0,"last_ally_attacker_character_id":1001,
        "party_snapshot":{"formation_id":1,"members":[{"character_id":1001,"position_no":1,"ability_ids":[0,0],"follower_character_ids":[0,0]}]},
        "calculation_master_fingerprints":{
            "character": hash, "skill": hash, "ability": hash,
            "offline_item": hash
        },
        "display_metadata_fingerprints":{"character_quest_display":hash,"skill_quest_display":""},
        "enemy_registration_remaining_seconds":"3fc00000","play_time_enabled":true,
        "ally_states":[actor.clone()],"enemy_states":[actor], "party_revision":1,
        "wave_plans":[], "drop_results":[], "drop_slot_count":0, "drop_evaluated_enemies":[]});
    let current = json!([snapshot.to_string()]);
    assert!(apply(state.clone(), "canSave", &current).is_ok());
    let mut helper_snapshot = snapshot.clone();
    helper_snapshot["party_snapshot"]["members"].as_array_mut().unwrap().push(
        json!({"character_id":1002,"position_no":2,"ability_ids":[0,0],"follower_character_ids":[0,0]}));
    helper_snapshot["ally_states"][0]["formation_slot_id"] = json!(1);
    let mut helper_actor = helper_snapshot["ally_states"][0].clone();
    helper_actor["character_id"] = json!(1002);
    helper_actor["formation_slot_id"] = json!(2);
    helper_snapshot["ally_states"]
        .as_array_mut()
        .unwrap()
        .push(helper_actor);
    helper_snapshot["quest_helper"] =
        json!({"source":"guest","source_id":"candidate-1","character_id":1002,"position_no":2});
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&helper_snapshot).is_ok());
    assert!(
        apply(
            state.clone(),
            "canSave",
            &json!([helper_snapshot.to_string()])
        )
        .is_err()
    );
    for (field, invalid) in [
        ("source", json!("unknown")),
        ("source_id", json!("")),
        ("position_no", json!(3)),
        ("character_id", json!(0)),
    ] {
        let mut invalid_snapshot = helper_snapshot.clone();
        invalid_snapshot["quest_helper"][field] = invalid;
        assert!(reorsg_client::quest::checkpoint::validate_scheduling(&invalid_snapshot).is_err());
    }
    helper_snapshot["party_snapshot"]["members"][1]["character_id"] = json!(1001);
    helper_snapshot["ally_states"][1]["character_id"] = json!(1001);
    helper_snapshot["quest_helper"]["character_id"] = json!(1001);
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&helper_snapshot).is_err());
    helper_snapshot["last_ally_attacker_character_id"] = json!(0);
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&helper_snapshot).is_ok());
    let mut guest_equipped = helper_snapshot.clone();
    guest_equipped["party_snapshot"]["members"][1]["ability_ids"][0] = json!(1);
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&guest_equipped).is_err());
    let mut no_helper = helper_snapshot.clone();
    no_helper.as_object_mut().unwrap().remove("quest_helper");
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&no_helper).is_err());
    helper_snapshot["quest_helper"] = Value::Null;
    assert!(reorsg_client::quest::checkpoint::validate_scheduling(&helper_snapshot).is_err());
    let mut previous_wave = snapshot.clone();
    previous_wave["resume_wave_index"] = json!(2);
    let mut next_wave = previous_wave.clone();
    next_wave["resume_wave_index"] = json!(3);
    next_wave["drop_evaluated_enemies"] = json!([{"wave_index":2,"enemy_position":1}]);
    assert!(
        apply(
            state.clone(),
            "canSave",
            &json!([next_wave.to_string(), previous_wave.to_string()]),
        )
        .is_ok()
    );
    next_wave["drop_evaluated_enemies"][0]["wave_index"] = json!(1);
    assert!(
        apply(
            state.clone(),
            "canSave",
            &json!([next_wave.to_string(), previous_wave.to_string()]),
        )
        .is_err()
    );
    let identity = json!({"quest_run_id":1,"quest_id":23,"wave_index":1});
    assert!(
        apply(
            state.clone(),
            "retryCheckpoint",
            &json!([snapshot.to_string(), identity, capacity[0]])
        )
        .is_err()
    );
    let defeated =
        apply(state.clone(), "finalizeDefeat", &json!([identity])).unwrap()["state"].clone();
    assert_eq!(
        apply(defeated.clone(), "recovery", &current).unwrap()["answer"]["kind"],
        "defeat_confirmation"
    );
    assert_eq!(
        apply(defeated.clone(), "pendingReward", &json!([])).unwrap()["answer"],
        Value::Null
    );
    for key in ["quest_entry_pending", "kuu_access"] {
        let mut legacy = defeated.clone();
        legacy.as_object_mut().unwrap().remove(key);
        let error = apply(
            legacy.clone(),
            "retryCheckpoint",
            &json!([snapshot.to_string(), identity, capacity[0]]),
        )
        .unwrap_err();
        assert!(error.contains("旧形式の保存データ"));
        assert_eq!(legacy["balances"]["1"], 1);
    }
    let retry = apply(
        defeated.clone(),
        "retryCheckpoint",
        &json!([snapshot.to_string(), identity, capacity[0]]),
    )
    .unwrap();
    assert_eq!(retry["state"], defeated);
    assert_eq!(retry["state"]["results"], defeated["results"]);
    let mut wrong_defeated_run = defeated.clone();
    wrong_defeated_run["results"]["1"]["quest_run_id"] = json!(2);
    assert!(
        apply(
            wrong_defeated_run,
            "retryCheckpoint",
            &json!([snapshot.to_string(), identity, capacity[0]]),
        )
        .is_err()
    );
    let changed: Value =
        serde_json::from_str(retry["answer"]["snapshot"].as_str().unwrap()).unwrap();
    let mut expected = snapshot.clone();
    expected["quest_run_id"] = json!(2);
    assert_eq!(changed, expected);
    let paid = apply(
        defeated.clone(),
        "commitRetryCheckpoint",
        &json!([snapshot.to_string(), identity, capacity[0], retry["answer"]]),
    )
    .unwrap()["state"]
        .clone();
    assert_eq!(paid["next_run_id"], 3);
    assert_eq!(paid["balances"]["1"], 0);
    assert_eq!(paid["quest_entry_pending"], retry["answer"]);
    let previous_hash = &retry["answer"]["previous_sha256"];
    let plan = apply(
        paid.clone(),
        "paidContinueRecovery",
        &json!([previous_hash]),
    )
    .unwrap();
    assert_eq!(plan["answer"]["value"]["kind"], "paid_continue");
    assert_eq!(plan["answer"]["value"]["result"], identity);
    assert_eq!(plan["answer"]["checkpointDigest"], *previous_hash);
    assert_eq!(plan["state"], paid);
    let different = apply(
        paid.clone(),
        "paidContinueRecovery",
        &json!(["0".repeat(64)]),
    )
    .unwrap();
    assert_eq!(
        different["answer"],
        json!({"value":{"kind":"quest_entry_pending"}})
    );
    assert_eq!(different["state"], paid);
    assert!(apply(paid.clone(), "allocateRun", &capacity).is_err());
    let mut wrong_journal_run = paid.clone();
    wrong_journal_run["results"]["1"]["quest_run_id"] = json!(2);
    assert!(
        apply(
            wrong_journal_run,
            "finishQuestEntry",
            &json!([retry["answer"]["snapshot_sha256"]]),
        )
        .is_err()
    );
    let mut unsupported = paid.clone();
    let mut unsupported_snapshot = changed;
    unsupported_snapshot["schema_version"] = json!(u32::MAX);
    let text = unsupported_snapshot.to_string();
    let hash = {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(text.as_bytes()))
    };
    unsupported["quest_entry_pending"]["snapshot"] = json!(text);
    unsupported["quest_entry_pending"]["snapshot_sha256"] = json!(hash);
    assert!(apply(unsupported, "finishQuestEntry", &json!([hash])).is_err());
    let finished = apply(
        paid,
        "finishQuestEntry",
        &json!([retry["answer"]["snapshot_sha256"]]),
    )
    .unwrap();
    assert_eq!(finished["state"]["quest_entry_pending"], Value::Null);
    assert_eq!(finished["state"]["balances"]["1"], 0);
    let mut kuu = finished["state"].clone();
    kuu["kuu_access"] =
        json!({"started_at_ms":1000,"expires_at_ms":901000,"last_observed_ms":1000});
    let observed = apply(kuu.clone(), "observeKuuAccess", &json!([900999, 901000])).unwrap();
    assert_eq!(observed["answer"], 0);
    assert_eq!(
        observed["state"]["offline_balance_revision"],
        kuu["offline_balance_revision"]
    );
    let before = apply(kuu, "observeKuuAccess", &json!([900999, 900999])).unwrap();
    assert_eq!(before["answer"], 1);
    let reversed = apply(
        before["state"].clone(),
        "observeKuuAccess",
        &json!([900000, 900999]),
    )
    .unwrap();
    assert_eq!(reversed["answer"], 0);
    assert_eq!(reversed["state"]["kuu_access"]["last_observed_ms"], 901000);
    assert!(apply(state.clone(), "retryCheckpoint",
        &json!([snapshot.to_string(), {"quest_run_id":1,"quest_id":23,"wave_index":2}, capacity[0]])).is_err());
    let duplicate = format!(r#"{{"schema_version":5,{}"#, &snapshot.to_string()[1..]);
    let duplicate = json!([duplicate]);
    assert!(apply(state.clone(), "canSave", &duplicate).is_err());
    assert!(apply(state.clone(), "recovery", &duplicate).is_err());
    assert!(
        apply(
            state.clone(),
            "matchesCheckpoint",
            &json!([snapshot.to_string(), 1, identity])
        )
        .is_ok()
    );
    for args in [
        json!(["{}", null, null]),
        json!([r#"{"quest_run_id":1}"#, 1, {}]),
        json!([r#"{"quest_run_id":1,"quest_id":23,"resume_wave_index":0}"#, 1,
            {"quest_id":23,"wave_index":0}]),
    ] {
        assert!(apply(state.clone(), "matchesCheckpoint", &args).is_err());
    }
    let mut unissued = snapshot.clone();
    unissued["quest_run_id"] = state["next_run_id"].clone();
    let unissued = json!([unissued.to_string()]);
    assert!(apply(state.clone(), "recovery", &unissued).is_err());
    let timing =
        reorsg_client::quest::checkpoint::restore_timing(&snapshot["ally_states"][0]["state"])
            .unwrap();
    assert_eq!(timing.maximum.to_bits(), 0x3f800000);
    let restored = reorsg_client::quest::checkpoint::restore_wave_controls(&snapshot).unwrap();
    assert_eq!(restored.random.state(), u64::MAX);
    assert_eq!(
        restored.panels.map(|panel| panel.tray_type()),
        [0, 1, 5, 6, 0]
    );
    assert_eq!(
        restored
            .enemy_registration_remaining_seconds
            .value()
            .to_bits(),
        0x3fc00000
    );
    for (field, value) in [
        ("hp", json!(1)),
        ("remaining_wait_seconds", json!("40000000")),
        ("speed_current", json!(33)),
        ("act_time_enabled", Value::Null),
        ("order_score", json!("7f800000")),
        ("individual_turn_count", json!(-1)),
    ] {
        let mut invalid = snapshot.clone();
        invalid["ally_states"][0]["state"][field] = value;
        assert!(apply(state.clone(), "canSave", &json!([invalid.to_string()])).is_err());
        assert!(apply(state.clone(), "recovery", &json!([invalid.to_string()])).is_err());
    }
    for (path, value) in [
        ("/quest_id", json!(4294967296u64)),
        ("/resume_wave_index", json!(0)),
        ("/prng_state", json!("18446744073709551616")),
        ("/quest_initial_seed", json!(0)),
        (
            "/quest_definition_fingerprint_sha256",
            json!("A".repeat(64)),
        ),
        ("/opening_abilities_applied", json!(false)),
        ("/reserved_actions", json!([{}])),
        ("/quest_speed_multiplier", json!(3)),
        ("/panel_slots/1/index", json!(0)),
        ("/panel_slots/1/effect", json!("unknown")),
        ("/current_turn", json!(1)),
        ("/drop_slot_count", json!(1)),
        (
            "/drop_evaluated_enemies",
            json!([{"wave_index":2,"enemy_position":1}]),
        ),
        (
            "/drop_evaluated_enemies",
            json!([
                {"wave_index":1,"enemy_position":1},
                {"wave_index":1,"enemy_position":1}
            ]),
        ),
        ("/last_ally_attacker_character_id", json!(1002)),
        ("/ally_states/0/character_id", json!(1002)),
        ("/enemy_states/0/state/individual_turn_count", json!(1)),
        (
            "/calculation_master_fingerprints/offline_item",
            json!("A".repeat(64)),
        ),
        (
            "/display_metadata_fingerprints/skill_quest_display",
            json!(false),
        ),
    ] {
        let mut invalid = snapshot.clone();
        *invalid.pointer_mut(path).unwrap() = value;
        let args = json!([invalid.to_string()]);
        assert!(apply(state.clone(), "canSave", &args).is_err());
        assert!(apply(state.clone(), "recovery", &args).is_err());
    }
    let old_schema_four = json!(["{\"quest_run_id\":1,\"schema_version\":4}"]);
    assert!(apply(state.clone(), "canSave", &old_schema_four).is_err());
    for version in [json!(3), json!(null), json!("4")] {
        let old = json!([json!({"quest_run_id":1,"schema_version":version}).to_string()]);
        assert!(apply(state.clone(), "recovery", &old).is_err());
        assert!(apply(state.clone(), "canSave", &old).is_err());
    }
    state["balances"]["4"] = json!(0);
    state["balances"]["2"] = json!(10);
    state["episode_pt_by_character_id"] = json!({"1001":7490,"1003":7500,"1004":8000});
    let args = json!([1,23,[{"item_id":4,"count":3}],[{"item_id":4,"count":2},{"item_id":5,"count":4294967296u64}],
        {"1001":125,"1002":100,"1003":100,"1004":100},{"item_id":2,"count":315},
        {"enemy":315,"fixed":0,"drop":0},[1004,1001,1003,1002]]);
    let mut invalid_order = args.clone();
    invalid_order[7] = json!([1004, 1001, 1003, 1003]);
    let valid_without_order = apply(state.clone(), "finalize", &invalid_order).unwrap();
    assert!(
        valid_without_order["answer"]
            .get("episode_participant_order")
            .is_none()
    );
    let finalized = apply(state, "finalize", &args).unwrap();
    assert_eq!(finalized["answer"]["episode_participant_order"], args[7]);
    assert_eq!(
        finalized["answer"]["episode_pt_by_character_id"],
        json!({"1001":10,"1002":100})
    );
    let state = finalized["state"].clone();
    let mut invalid_legacy_reward = state.clone();
    invalid_legacy_reward["results"]["1"]["fixed_rewards"] =
        json!([{"item_id":4,"count":3},{"item_id":5,"count":1}]);
    for operation in ["pendingReward", "receive"] {
        assert!(apply(invalid_legacy_reward.clone(), operation, &json!([1])).is_err());
    }
    assert_eq!(
        finalized["answer"]["episode_points_at_finalization"],
        json!({"1001":7490,"1002":0,"1003":7500,"1004":8000})
    );
    assert_eq!(state["quest_clear_flags"], json!({}));
    assert_eq!(
        apply(state.clone(), "finalize", &args).unwrap()["answer"],
        finalized["answer"]
    );
    assert!(apply(state.clone(), "allocateRun", &capacity).is_err());
    assert!(apply(state.clone(), "canSave", &current).is_err());
    let mut missing_balance = state.clone();
    missing_balance["balances"] = json!({});
    assert!(apply(missing_balance, "receive", &json!([1])).is_err());
    let mut overflowing_episode = state.clone();
    overflowing_episode["episode_pt_by_character_id"]["1001"] = json!(9_007_199_254_740_991u64);
    assert!(apply(overflowing_episode, "receive", &json!([1])).is_err());
    let mut legacy = state.clone();
    legacy["results"]["1"]
        .as_object_mut()
        .unwrap()
        .remove("episode_participants");
    let legacy_receipt = apply(legacy, "receive", &json!([1])).unwrap();
    assert_eq!(
        legacy_receipt["answer"]["episode_summary"],
        json!({"1001":{"previous_points":7490,"previous_level":4,"points":7500,"level":5},
            "1002":{"previous_points":0,"previous_level":0,"points":100,"level":0}})
    );
    let first = apply(state, "receive", &json!([1])).unwrap();
    assert_eq!(
        legacy_receipt["state"]["episode_pt_by_character_id"],
        first["state"]["episode_pt_by_character_id"]
    );
    assert_eq!(first["answer"]["episode_summary"]["1003"]["points"], 7500);
    assert_eq!(first["answer"]["episode_participant_order"], args[7]);
    assert_eq!(
        first["answer"]["episode_summary"]["1003"]["previous_points"],
        7500
    );
    let again = apply(first["state"].clone(), "receive", &json!([1])).unwrap();
    assert_eq!(first, again);
    let mut committed_args = args.clone();
    committed_args[4] = first["answer"]["episode_pt_by_character_id"].clone();
    assert_eq!(
        apply(first["state"].clone(), "finalize", &committed_args).unwrap()["answer"],
        first["answer"]
    );
    assert_eq!(again["state"]["quest_clear_flags"], json!({"23.json":true}));
    let mut unverified = first["state"].clone();
    unverified["applied_runs"] = json!([]);
    assert!(apply(unverified.clone(), "receive", &json!([1])).is_err());
    assert!(apply(unverified.clone(), "pendingReward", &json!([])).is_err());
    assert!(apply(unverified, "acknowledge", &json!([1])).is_err());
    assert_eq!(again["state"]["balances"]["4"], 5);
    assert_eq!(again["state"]["balances"]["2"], 325);
    assert_eq!(again["state"]["balances"]["5"], 4294967296u64);
    assert_eq!(
        again["state"]["episode_pt_by_character_id"],
        json!({"1001":7500,"1002":100,"1003":7500,"1004":8000})
    );
    assert_eq!(again["state"]["offline_balance_revision"], 1);
    let cleanup = apply(again["state"].clone(), "recovery", &current).unwrap();
    assert_eq!(cleanup["answer"]["kind"], "completed");
    assert_eq!(cleanup["answer"]["result"]["reward_applied"], true);
    let mut missing_clear_flag = again["state"].clone();
    missing_clear_flag["quest_clear_flags"] = json!({});
    assert!(apply(missing_clear_flag, "recovery", &current).is_err());
    let mut wrong_run_result = again["state"].clone();
    wrong_run_result["results"]["1"]["quest_run_id"] = json!(2);
    assert!(apply(wrong_run_result, "recovery", &current).is_err());
    assert_eq!(
        cleanup["answer"]["result"]["reward_receipt_acknowledged"],
        false
    );
    let mut inconsistent = snapshot.clone();
    inconsistent["quest_id"] = json!(7);
    assert!(
        apply(
            again["state"].clone(),
            "recovery",
            &json!([inconsistent.to_string()])
        )
        .is_err()
    );
    let acknowledged = apply(again["state"].clone(), "acknowledge", &json!([1])).unwrap();
    let mut named_capacity = capacity.clone();
    named_capacity
        .as_array_mut()
        .unwrap()
        .push(json!({"quest_id":23,"quest_name":"Fixture Quest"}));
    let replay = apply(
        acknowledged["state"].clone(),
        "allocateRun",
        &named_capacity,
    )
    .unwrap();
    assert_eq!(replay["answer"], 2);
    let mut duplicate_fixed = args.clone();
    duplicate_fixed[0] = json!(2);
    assert!(apply(replay["state"].clone(), "finalize", &duplicate_fixed).is_err());
    let repeat = apply(
        replay["state"].clone(),
        "finalize",
        &json!([2,23,[],[{"item_id":4,"count":2}]]),
    )
    .unwrap();
    let received = apply(repeat["state"].clone(), "receive", &json!([2])).unwrap();
    assert_eq!(repeat["answer"]["quest_name"], "Fixture Quest");
    assert_eq!(
        received["state"]["results"]["2"]["quest_name"],
        "Fixture Quest"
    );
    assert_eq!(received["state"]["balances"]["4"], 7);
    assert_eq!(
        received["state"]["quest_clear_flags"],
        json!({"23.json":true})
    );
    let mut erased = acknowledged["state"].clone();
    erased["results"] = json!({});
    assert!(apply(erased.clone(), "finalize", &args).is_err());
    assert!(apply(erased.clone(), "receive", &json!([1])).is_err());
    assert!(apply(erased.clone(), "recovery", &current).is_err());
    assert!(apply(erased, "canSave", &current).is_err());
}

#[test]
fn empty_first_clear_sets_the_flag_only_at_receipt_and_rejects_damaged_flags() {
    use reorsg_client::quest::storage::apply;

    let state = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{},"applied_runs":[],"next_run_id":2,
        "offline_balance_revision":0,"balances":{},"results":{}});
    for (id, day, restriction) in [
        (1_001_001, 1, Value::Null),
        (1_001_001, 0, json!("QUEST_DAILY_UNAVAILABLE")),
        (1_300_001, 0, json!("QUEST_GRAND_KEY_UNAVAILABLE")),
        (1_300_002, 0, json!("QUEST_GRAND_FLOOR_LOCKED")),
        (1_303_060, 0, json!("QUEST_GRAND_FLOOR_LOCKED")),
    ] {
        let result = apply(
            state.clone(),
            "questAdmissionRestriction",
            &json!([id, day]),
        )
        .unwrap();
        assert_eq!(result["answer"], restriction);
        assert_eq!(result["state"], state);
    }
    let mut kuu = state.clone();
    kuu["kuu_access"] =
        json!({"started_at_ms":1000,"expires_at_ms":901000,"last_observed_ms":1000});
    let admitted = apply(
        kuu.clone(),
        "questAdmissionRestriction",
        &json!([1_100_001,0,{"wall":900999,"monotonic":900999}]),
    )
    .unwrap();
    assert_eq!(admitted["answer"], Value::Null);
    assert_eq!(admitted["state"]["kuu_access"]["last_observed_ms"], 900999);
    assert_eq!(admitted["state"]["balances"], kuu["balances"]);
    let expired = apply(
        admitted["state"].clone(),
        "questAdmissionRestriction",
        &json!([1_100_001,0,{"wall":901000,"monotonic":901000}]),
    )
    .unwrap();
    assert_eq!(expired["answer"], "QUEST_KUU_ACCESS_EXPIRED");
    let rollback = apply(
        admitted["state"].clone(),
        "questAdmissionRestriction",
        &json!([1_100_001,0,{"wall":900998,"monotonic":900999}]),
    )
    .unwrap();
    assert_eq!(rollback["answer"], "QUEST_KUU_ACCESS_EXPIRED");
    assert_eq!(rollback["state"]["kuu_access"]["last_observed_ms"], 901000);
    let grand = apply(state.clone(), "finalize", &json!([1, 1_300_001, [], []])).unwrap();
    let restriction = |state, id| {
        apply(state, "questAdmissionRestriction", &json!([id, 0])).unwrap()["answer"].clone()
    };
    assert_eq!(
        restriction(grand["state"].clone(), 1_300_002),
        "QUEST_GRAND_FLOOR_LOCKED"
    );
    let received_grand = apply(grand["state"].clone(), "receive", &json!([1])).unwrap();
    assert_eq!(
        restriction(received_grand["state"].clone(), 1_300_002),
        "QUEST_GRAND_KEY_UNAVAILABLE"
    );
    assert_eq!(
        restriction(received_grand["state"].clone(), 1_301_002),
        "QUEST_GRAND_FLOOR_LOCKED"
    );
    let read = apply(state.clone(), "recordStoryRead", &json!(["11101"])).unwrap();
    assert_eq!(read["answer"], true);
    assert_eq!(read["state"]["story_read_flags"], json!({"11101":true}));
    assert_eq!(read["state"]["quest_clear_flags"], json!({}));
    assert_eq!(
        apply(read["state"].clone(), "recordStoryRead", &json!(["11101"])).unwrap()["answer"],
        false
    );
    assert!(apply(state.clone(), "recordStoryRead", &json!(["011101"])).is_err());
    let pending = apply(state.clone(), "finalize", &json!([1, 101, [], []])).unwrap();
    assert_eq!(pending["state"]["quest_clear_flags"], json!({}));
    let mut duplicate_fixed = pending["state"].clone();
    duplicate_fixed["quest_clear_flags"] = json!({"101.json":true});
    duplicate_fixed["results"]["1"]["fixed_rewards"] = json!([{"item_id":1,"count":1}]);
    assert_eq!(
        apply(duplicate_fixed, "receive", &json!([1])).unwrap_err(),
        "Fixed clear rewards already granted for this Quest"
    );
    let received = apply(pending["state"].clone(), "receive", &json!([1])).unwrap();
    assert_eq!(
        received["state"]["quest_clear_flags"],
        json!({"101.json":true})
    );
    let mut missing_received_flag = received["state"].clone();
    missing_received_flag["quest_clear_flags"] = json!({});
    for (operation, arguments) in [
        ("pendingReward", json!([])),
        ("readAppliedReward", json!([1, false])),
        ("receive", json!([1])),
    ] {
        assert!(apply(missing_received_flag.clone(), operation, &arguments).is_err());
    }
    for flags in [
        Value::Null,
        json!({"0101.json":true}),
        json!({"101.json":false}),
    ] {
        let mut invalid = state.clone();
        invalid["quest_clear_flags"] = flags;
        assert!(apply(invalid, "questCleared", &json!([101])).is_err());
    }
    let mut missing = state;
    missing.as_object_mut().unwrap().remove("quest_clear_flags");
    assert!(apply(missing, "questCleared", &json!([101])).is_err());
}

#[test]
fn reward_balance_overflow_is_rejected_at_the_safe_integer_boundary() {
    let mut state = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{},"applied_runs":[],"next_run_id":2,"offline_balance_revision":0,"balances":{"1":0,"2":9007199254740991u64},"results":{"1":{
        "quest_run_id":1,"quest_id":7,"result_finalized":true,"reward_applied":false,"reward_receipt_acknowledged":false,
        "fixed_rewards":[{"item_id":1,"count":2}],"drops":[],"gold_reward":{"item_id":2,"count":1}}}});
    assert_eq!(
        apply(state.clone(), "receive", &json!([1])),
        Err("所持数の上限です".into())
    );
    let plan = apply(state.clone(), "rewardRecoveryPlan", &json!([1])).unwrap()["answer"].clone();
    assert_eq!(plan["items"][0]["reduction"], 1);
    let repaired = apply(state.clone(), "receiveRecovered", &json!([1, plan])).unwrap();
    assert_eq!(repaired["state"]["balances"]["2"], 9_007_199_254_740_991u64);
    assert_eq!(repaired["answer"]["recovery_reductions"], plan);
    assert_eq!(
        apply(
            repaired["state"].clone(),
            "receiveRecovered",
            &json!([1, plan])
        )
        .unwrap(),
        repaired
    );
    state["balances"]["2"] = json!(9007199254740990u64);
    let changed = apply(state.clone(), "receiveRecovered", &json!([1, plan])).unwrap();
    assert_eq!(changed["answer"]["recovery_plan_changed"], true);
    assert_eq!(changed["state"], state);
    let received = apply(state, "receive", &json!([1])).unwrap();
    assert_eq!(
        received["state"]["balances"],
        json!({"1":2,"2":9007199254740991u64})
    );
    assert_eq!(received["state"]["results"]["1"]["reward_applied"], true);
}
#[test]
fn clear_reward_totals_round_gold_once_and_credit_only_the_ability_owner() {
    use reorsg_client::quest::{
        Controller,
        reward_totals::{self, RewardLine, RewardMember},
    };
    let members = [
        RewardMember {
            character_id: 1001,
            episode_effect_level: Some(2),
        },
        RewardMember {
            character_id: 1002,
            episode_effect_level: None,
        },
    ];
    let mut controller = Controller::default();
    controller.begin(1, 2).unwrap();
    controller.checkpoint_committed().unwrap();
    controller.outcome(false, false).unwrap();
    assert_eq!(controller.phase(), reorsg_client::quest::Phase::Failed);
    assert!(controller.reward_totals(13, &[1, 2], &members).is_err());
    controller.begin(1, 1).unwrap();
    controller.checkpoint_committed().unwrap();
    controller.outcome(false, false).unwrap();
    let rewards = controller.reward_totals(13, &[1, 2], &members).unwrap();
    assert_eq!(rewards.gold, 16);
    let fixed = [
        RewardLine {
            item_id: 2,
            count: 30,
        },
        RewardLine {
            item_id: 4,
            count: 1,
        },
    ];
    let drops = [
        RewardLine {
            item_id: 4,
            count: 2,
        },
        RewardLine {
            item_id: 2,
            count: 10,
        },
        RewardLine {
            item_id: 4,
            count: 5,
        },
    ];
    let finalized = reward_totals::finalize(170, &fixed, &drops, &[2, 3], &members).unwrap();
    assert_eq!(finalized.gold_breakdown.enemy, 170);
    assert_eq!(finalized.gold_breakdown.fixed, 30);
    assert_eq!(finalized.gold_breakdown.drop, 10);
    assert_eq!(
        finalized.gold_reward,
        Some(RewardLine {
            item_id: 2,
            count: 315
        })
    );
    assert_eq!(finalized.fixed_rewards, [fixed[1]]);
    assert_eq!(finalized.episode_participant_order, [1001, 1002]);
    assert_eq!(finalized.drops, [drops[0], drops[2]]);
    assert_eq!(
        rewards.episode_pt_by_character_id,
        [(1001, 150), (1002, 100)].into()
    );
    assert!(
        controller
            .reward_totals(9_007_199_254_740_991, &[1], &members)
            .is_err()
    );
}
#[test]
fn enemy_gold_uses_primary_slots_and_the_evaluated_ledger() {
    use reorsg_client::quest::{
        reward_totals::enemy_gold,
        runtime::placement::{Enemy, FixedEnemy, Placement, prepare},
    };
    let fixed_enemy = |id, slot| FixedEnemy {
        enemy: Enemy {
            id,
            bosstype: 0,
            drop: Default::default(),
        },
        slot,
        multi: vec![],
    };
    let waves = prepare(
        &[
            Placement::Fixed(vec![fixed_enemy(7, 9), fixed_enemy(8, 2)]),
            Placement::Fixed(vec![fixed_enemy(7, 4)]),
        ],
        0,
        1,
    )
    .unwrap()
    .waves;
    let status = |gold| {
        serde_json::from_value(json!({
            "attribute":0,"hp":1.0,"attack":0.0,"defense":0.0,"speed":1,
            "skill1":0,"skill2":0,"gold":gold,"objecttype":0,"animationeffect":0
        }))
        .unwrap()
    };
    let enemy_status = [("7".to_owned(), status(15)), ("8".to_owned(), status(500))].into();
    assert_eq!(
        enemy_gold(&waves, &enemy_status, &[(1, 9), (2, 4)].into()).unwrap(),
        30
    );
    assert!(enemy_gold(&waves, &enemy_status, &[(1, 1)].into()).is_err());
    assert!(enemy_gold(&waves, &enemy_status, &[(3, 4)].into()).is_err());
}

#[test]
fn quest_capacity_bounds_auto_gold_and_four_possible_drops_without_a_roll() {
    use reorsg_client::quest::{
        Definition,
        data::Reward,
        placement::{Drop, Enemy, FixedEnemy, Placement},
        reward_capacity,
        reward_totals::RewardMember,
    };
    let enemy = |id, probability, count| Enemy {
        id,
        bosstype: 0,
        drop: [(5, Drop { probability, count })].into(),
    };
    let status = |gold| {
        serde_json::from_value(json!({
            "attribute":0,"hp":1.0,"attack":0.0,"defense":0.0,"speed":1,
            "skill1":0,"skill2":0,"gold":gold,"objecttype":0,"animationeffect":0
        }))
        .unwrap()
    };
    let definition = Definition {
        clear_rewards: vec![],
        enemy_status: [
            ("1".to_string(), status(20)),
            ("2".to_string(), status(100)),
        ]
        .into(),
        waves: vec![
            Placement::Fixed(vec![FixedEnemy {
                enemy: enemy(1, 0.0, 999),
                slot: 1,
                multi: vec![2, 3],
            }]),
            Placement::Auto {
                min_count: 1,
                max_count: 3,
                candidates: vec![enemy(1, 1.0, 4_294_967_296), enemy(2, 0.5, 5)],
            },
        ],
    };
    let members = [RewardMember {
        character_id: 1,
        episode_effect_level: Some(1),
    }];
    let capacity = reward_capacity::upper_bound(
        &definition,
        &[Reward {
            item_id: 2,
            count: 11,
        }],
        &[2],
        &members,
    )
    .unwrap();
    assert_eq!(
        capacity.item_amounts,
        [(2, 397), (5, 17_179_869_184)].into()
    );
    assert_eq!(capacity.episode_pt_by_character_id, [(1, 125)].into());
}
