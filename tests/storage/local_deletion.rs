use reorsg_client::quest::deletion as d;
use serde_json::{Value, json};

fn state() -> Value {
    let mut state = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{"23.json":true},"next_run_id":8,"next_owned_instance_id":9,
        "next_gacha_operation_id":5,"last_gacha_time_us":123,"offline_balance_revision":4,
        "inventory_revision":3,"balances":{"1":8,"2":7,"3":6,"4":5},
        "episode_pt_by_character_id":{"1001":7500},"results":{"7":{"quest_run_id":7,"reward_applied":true,"reward_receipt_acknowledged":true}},
        "applied_runs":[7],"owned_characters":vec![json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0}); 9999]});
    state["owned_characters"][0] =
        json!({"owned_instance_id":8,"character_id":1001,"level":1,"limit_break":0});
    state
}

#[test]
fn economic_delete_is_atomic_and_preserves_identity_and_unselected_data() {
    let original = state();
    let control = d::initial_control();
    let selection =
        json!({"categories":["currency:1","ownership","history","episode"],"assetPaths":[]});
    let plan = d::prepare(&original, &control, &selection, &json!([]), &json!([])).unwrap();
    let mut changed = original.clone();
    changed["balances"]["2"] = json!(9);
    assert!(d::commit(changed, control.clone(), &plan, &plan).is_err());
    let result = d::commit(original.clone(), control, &plan, &plan).unwrap();
    let state = &result["state"];
    assert_eq!(state["balances"], json!({"1":0,"2":7,"3":6,"4":5}));
    assert_eq!(state["offline_balance_revision"], 5);
    assert_eq!(state["inventory_revision"], 4);
    assert!(
        state["owned_characters"]
            .as_array()
            .unwrap()
            .iter()
            .all(|slot| slot
                == &json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0}))
    );
    assert_eq!(state["results"], json!({}));
    assert_eq!(state["quest_clear_flags"], json!({"23.json":true}));
    assert_eq!(state["episode_pt_by_character_id"], json!({}));
    for key in [
        "initialized",
        "next_run_id",
        "next_owned_instance_id",
        "next_gacha_operation_id",
        "last_gacha_time_us",
        "applied_runs",
    ] {
        assert_eq!(state[key], original[key]);
    }
    let control = result["control"].clone();
    assert!(d::finish(control.clone()).is_err());
    assert!(d::guard(&control, &json!(0)).is_err());
    let control = d::progress(control, "settings/gacha/owned_characters.json").unwrap();
    let control = d::finish(control).unwrap();
    assert!(d::guard(&control, &json!(0)).is_err());
    let second = d::prepare(state, &control, &selection, &json!([]), &json!([])).unwrap();
    let again = d::commit(state.clone(), control, &second, &second).unwrap();
    assert_eq!(again["state"], *state);
}

#[test]
fn additional_item_deletion_freezes_the_master_and_saved_balance_union() {
    let mut original = state();
    original["balances"]["8"] = json!(12);
    let control = d::initial_control();
    let plan = |categories, ids| {
        d::prepare(
            &original,
            &control,
            &json!({"categories":categories,"assetPaths":[],"masterItemIds":ids}),
            &json!([]),
            &json!([]),
        )
        .unwrap()
    };
    let all = plan(["currency:all"], [5, 7]);
    assert_eq!(
        all["summary"][0]["targets"],
        json!([
            {"item_id":1,"before":8},{"item_id":2,"before":7},{"item_id":3,"before":6},
            {"item_id":4,"before":5},{"item_id":5,"before":0},{"item_id":7,"before":0},{"item_id":8,"before":12}
        ])
    );
    let changed = plan(["currency:all"], [5, 9]);
    assert!(d::commit(original.clone(), control.clone(), &all, &changed).is_err());
    let single = plan(["currency:8"], [5, 7]);
    let result = d::commit(original, control, &single, &single).unwrap();
    assert_eq!(
        result["state"]["balances"],
        json!({"1":8,"2":7,"3":6,"4":5,"8":0})
    );
    assert_eq!(result["state"]["offline_balance_revision"], 5);
}

#[test]
fn file_deletion_confirms_paths_and_recovers_only_unfinished_targets() {
    let mut checkpoint = json!({"categories":["checkpoint"],"files":[],
        "state":{"quest_checkpoint":"{}"}});
    assert!(d::checkpoint_only(&checkpoint));
    checkpoint["categories"] = json!(["checkpoint", "party"]);
    assert!(!d::checkpoint_only(&checkpoint));
    checkpoint["categories"] = json!(["checkpoint"]);
    checkpoint["state"] = Value::Null;
    checkpoint["files"] = json!([{"path":".cache/quest.json","category":"checkpoint"}]);
    assert!(d::checkpoint_only(&checkpoint));
    checkpoint["files"][0]["path"] = json!("settings/quest_party.json");
    assert!(!d::checkpoint_only(&checkpoint));

    let allowed = json!(["assets/voice/a.hca", "assets/data/master.json"]);
    let files = json!([
        {"path":"assets/voice/a.hca","sha256":"a".repeat(64),"size":2},
        {"path":"settings/quest_party.json","sha256":"b".repeat(64),"size":3},
        {"path":"settings/gacha/owned_characters.json"},{"path":"assets/data/master.json"},
        {"path":"game_info.json"},{"path":"cache/game_assets/candidate.json"}]);
    let control = d::initial_control();
    let selection = json!({"categories":["assets","party","settings","cache"],"assetPaths":["assets/voice/a.hca"]});
    let plan = d::prepare(&Value::Null, &control, &selection, &files, &allowed).unwrap();
    assert_eq!(plan["files"].as_array().unwrap().len(), 2);
    let committed = d::commit(Value::Null, control, &plan, &plan).unwrap();
    let mut control = committed["control"].clone();
    assert!(d::resume(&control, &allowed).is_ok());
    assert!(d::progress(control.clone(), "game_info.json").is_err());
    control = d::progress(control, "assets/voice/a.hca").unwrap();
    assert_eq!(
        d::progress(control.clone(), "assets/voice/a.hca").unwrap(),
        control
    );
    assert!(d::finish(control.clone()).is_err());
    let mut corrupt = control.clone();
    corrupt["pending"]["files"][0]["path"] = json!("game_info.json");
    assert!(d::resume(&corrupt, &allowed).is_err());
    control = d::progress(control, "settings/quest_party.json").unwrap();
    assert!(d::finish(control).is_ok());
}

#[test]
fn invalid_economy_and_pending_rewards_are_not_reset_by_deletion() {
    let control = d::initial_control();
    let selected = json!({"categories":["history"],"assetPaths":[]});
    let mut pending = state();
    pending["results"]["7"]["reward_receipt_acknowledged"] = json!(false);
    assert!(d::prepare(&pending, &control, &selected, &json!([]), &json!([])).is_err());
    assert!(d::prepare(&Value::Null, &control, &selected, &json!([]), &json!([])).is_err());
    let mut corrupt = state();
    corrupt["applied_runs"] = json!(null);
    assert!(d::prepare(&corrupt, &control, &selected, &json!([]), &json!([])).is_err());
    assert!(
        d::prepare(
            &state(),
            &control,
            &json!({"categories":[],"assetPaths":[]}),
            &json!([]),
            &json!([])
        )
        .is_err()
    );
}
