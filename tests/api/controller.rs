use reorsg_client::api::controller::Controller;
use serde_json::json;

#[test]
fn uncertainty_blocks_repetition_until_matching_snapshot_arrives() {
    let mut state = Controller::default();
    let principal = json!({"principal_epoch":1,"player_id":"1"});
    let epoch = state
        .begin_change("party", "UpdateArenaParty", json!({}), &principal)
        .unwrap();
    assert_eq!(state.can_change("party"), Err("operation_blocked"));
    let failure = json!({"ok":false,"sent":true,"kind":"http_error","status":503});
    state.finish_change("party", epoch, failure.clone(), true);
    assert_eq!(state.operation("party")["outcome"], "unknown_outcome");
    assert!(
        state
            .begin_sync("party", "GetGuildBattleParty", &json!({}))
            .is_err()
    );
    state
        .begin_sync("party", "GetArenaParty", &json!({}))
        .unwrap();
    state.finish_sync("party", epoch, json!({"ok":true,"value":{}}));
    assert_eq!(state.operation("party")["outcome"], "unknown_outcome");
    assert_eq!(state.can_change("party"), Ok(()));
    state
        .begin_change("party", "UpdateArenaParty", json!({}), &principal)
        .unwrap();
    assert_eq!(state.history()[0]["request_epoch"], epoch);
    assert_eq!(
        state.finish_change("party", epoch, failure, true)["kind"],
        "stale_response"
    );
}

#[test]
fn invalidation_cannot_reuse_pending_read_identity() {
    let mut state = Controller::default();
    let principal = json!({"principal_epoch":1,"player_id":"1"});
    let first = state
        .begin_read("party", "GetArenaParty", json!({}), &principal)
        .unwrap();
    state.invalidate();
    let second = state
        .begin_read("party", "GetArenaParty", json!({}), &principal)
        .unwrap();
    assert!(second > first);
    assert_eq!(
        state.finish_read("party", first, json!({"ok":true,"value":{}}), true)["kind"],
        "stale_response"
    );
    state.end_read("party", first);
    state.finish_read(
        "party",
        second,
        json!({"ok":true,"value":{"revision":2}}),
        true,
    );
    assert_eq!(state.cached("party")["value"]["revision"], 2);
}
