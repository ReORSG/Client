use reorsg_client::api::subscription::Subscription;
use serde_json::json;

#[test]
fn backoff_is_capped_and_valid_update_resets_it() {
    let mut state = Subscription::default();
    state.stop();
    let generation = state.generation();
    for expected in [1000, 2000, 4000, 8000, 16000, 30000, 30000] {
        state.begin("1", &json!({"principal_epoch":2}));
        assert_eq!(state.disconnected(json!("network")), expected);
        state.retry();
    }
    state.begin("1", &json!({"principal_epoch":2}));
    state.snapshot(json!({"score":1}));
    assert_eq!(
        state.update(json!({"guild_battle_id":"2"})),
        Err("stream_battle_mismatch")
    );
    assert_eq!(state.state()["phase"], "subscribing");
    state
        .update(json!({"guild_battle_id":"1","score":2}))
        .unwrap();
    assert_eq!(state.disconnected(json!("stream_disconnected")), 1000);
    state.stop();
    assert!(state.generation() > generation);
    assert!(state.state().is_null());
}
