use reorsg_client::audio::key_cache::dispatch;
use serde_json::json;

#[test]
fn stale_decoder_failure_cannot_remove_replaced_cache_entry() {
    let cache = dispatch("normalize", &json!(["invalid"])).unwrap();
    let cache = dispatch(
        "update",
        &json!([cache, "id", "synthetic.hca", "hash", "123", null]),
    )
    .unwrap();
    assert_eq!(
        dispatch("select", &json!([cache, "id", "synthetic.hca", "hash"])).unwrap(),
        "123"
    );
    assert_eq!(
        dispatch(
            "update",
            &json!([cache, "id", "synthetic.hca", "hash", null, "122"])
        )
        .unwrap(),
        serde_json::Value::Null
    );
    assert_eq!(
        dispatch(
            "update",
            &json!([cache, "id", "synthetic.hca", "hash", null, "123"])
        )
        .unwrap()["entries"],
        json!({})
    );
}

#[test]
fn cache_requires_matching_identity_and_canonical_decimal_text() {
    let invalid =
        json!({"entries":{"id":{"filename":"test","sha256":"hash","key_decimal":"0123"}}});
    assert_eq!(
        dispatch("select", &json!([invalid, "id", "test", "hash"])).unwrap(),
        ""
    );
    assert_eq!(
        dispatch("id", &json!(["test", "hash"])).unwrap(),
        "dGVzdA.hash"
    );
    let cache = dispatch(
        "normalize",
        &json!(["{\"schema_version\":1,\"entries\":[]}"]),
    )
    .unwrap();
    assert_eq!(cache, json!({"schema_version":1,"entries":{}}));
}
