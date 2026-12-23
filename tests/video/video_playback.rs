use reorsg_client::video::playback::dispatch;
use serde_json::json;

#[test]
fn video_queue_preserves_equal_timestamp_order_and_enforces_bound() {
    assert_eq!(
        dispatch("enqueue", &json!([[10, 20, 20, 30], 20])).unwrap(),
        3
    );
    assert!(dispatch("enqueue", &json!([[0, 1, 2, 3, 4, 5, 6, 7], 8])).is_err());
    assert_eq!(dispatch("ready", &json!([1.5, 1, 500000])).unwrap(), true);
    assert_eq!(dispatch("ready", &json!([1.5, 1, 500001])).unwrap(), false);
    assert_eq!(dispatch("timestamp", &json!([3, 30])).unwrap(), 100000.0);
}

#[test]
fn audio_metadata_and_key_candidate_validation_reject_mismatches() {
    assert_eq!(dispatch("audioCodec", &json!([2])).unwrap(), "adx");
    assert!(dispatch("audioMetadata", &json!([22050, 2, 44100, 2])).is_err());
    assert!(dispatch("keys", &json!([123, []])).is_err());
    assert!(dispatch("keys", &json!([null, ["invalid"]])).is_err());
    assert_eq!(dispatch("keys", &json!([null, []])).unwrap(), json!([null]));
}
