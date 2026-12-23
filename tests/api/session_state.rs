use reorsg_client::api::session::{Session, uint64};
use serde_json::json;

#[test]
fn transitions_invalidate_before_browser_callbacks() {
    let mut session = Session::default();
    assert!(session.capture().is_err());
    session.begin_authentication();
    let epoch = session.finish_transition();
    session
        .complete_authentication(epoch, &json!({"player_id":"1", "access_token":"synthetic"}))
        .unwrap();
    assert!(!session.connected());
    session.finish_transition();
    let principal = session.capture().unwrap();
    assert!(session.is_current(&principal));
    session.disconnect();
    assert!(!session.is_current(&principal));
    assert!(session.capture().is_err());
    session.finish_transition();
    assert_eq!(session.state()["kind"], "guest");
    assert_eq!(
        session.complete_authentication(epoch, &json!({})),
        Err("stale_authentication")
    );
}

#[test]
fn decimal_ids_are_lossless_and_tokens_reject_line_breaks() {
    assert!(uint64(&json!("18446744073709551615"), false, false).is_ok());
    assert!(uint64(&json!("18446744073709551615"), true, false).is_err());
    for invalid in [
        json!(1),
        json!("01"),
        json!("18446744073709551616"),
        json!("-1"),
    ] {
        assert!(uint64(&invalid, false, false).is_err());
    }
    let mut session = Session::default();
    session.begin_authentication();
    let epoch = session.finish_transition();
    assert_eq!(
        session.complete_authentication(epoch, &json!({"player_id":"1", "access_token":"x\ny"})),
        Err("invalid_authentication_response")
    );
    assert_eq!(session.state()["kind"], "authenticating");
}
