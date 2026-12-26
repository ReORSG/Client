use reorsg_client::api::{
    authorization,
    browser_policy::{self, ResponseBody},
};
use serde_json::json;

#[test]
fn request_identity_and_header_failure_precedence_are_preserved() {
    let contract = json!({"auth":"bearer"});
    assert_eq!(
        browser_policy::check_request("GetArenaParty", &contract, &json!({"player_id":"1"})),
        Err("identity_is_session_owned")
    );
    assert_eq!(
        browser_policy::headers("GetArenaParty", 401, &json!(null), &json!("text/html"))["kind"],
        "unauthenticated"
    );
    assert_eq!(
        browser_policy::headers(
            "GetArenaParty",
            200,
            &json!(null),
            &json!("Application/X-Protobuf; charset=binary")
        )["value"]["success"],
        true
    );
    assert_eq!(
        browser_policy::headers(
            "StartArenaBattle",
            500,
            &json!(null),
            &json!("application/x-protobuf")
        )["value"]["decode_error"],
        false
    );
    let mut body = ResponseBody::new(3.0).unwrap();
    body.append(&[1, 2]).unwrap();
    assert!(body.append(&[3, 4]).is_err());
    assert_eq!(body.take(), vec![1, 2]);
}

#[test]
fn authorization_state_expiry_and_base64url_are_exact() {
    assert_eq!(
        reorsg_client::serialization::base64url::encode(&[0, 1, 2, 255]),
        "AAEC_w"
    );
    let saved=json!({"created_at":1000,"state":"synthetic-state","client_origin":"https://client.invalid","public_api_origin":"https://api.invalid","verifier":"a".repeat(43)}).to_string();
    let check = |now| {
        authorization::pending(
            &saved,
            &json!("synthetic-state"),
            &json!("https://client.invalid"),
            &json!("https://api.invalid"),
            &json!(now),
        )
    };
    assert!(check(1000).is_ok());
    assert!(check(300999).is_ok());
    assert!(check(301000).is_err());
    assert!(check(999).is_err());
}
