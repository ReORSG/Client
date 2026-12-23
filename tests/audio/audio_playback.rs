use reorsg_client::audio::playback::Mixer;
use serde_json::json;

#[test]
fn transition_invalidates_effects_but_keeps_background_music() {
    let mut mixer = Mixer::default();
    let bgm = mixer.call("begin", &json!(["bgm", "music", true])).unwrap();
    let se = mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    let voice = mixer
        .call("begin", &json!(["voice", "line", true]))
        .unwrap();
    assert_eq!(
        mixer.call("transition", &json!(["music"])).unwrap(),
        json!([se["id"], voice["id"]])
    );
    mixer.call("volumePercent", &json!(["bgm", 25])).unwrap();
    assert_eq!(
        mixer.call("begin", &json!(["bgm", "music", true])).unwrap()["duplicate"],
        true
    );
    assert_eq!(
        mixer
            .call("current", &json!([se["id"], se["epoch"]]))
            .unwrap(),
        false
    );
    assert_eq!(
        mixer
            .call("current", &json!([bgm["id"], bgm["epoch"]]))
            .unwrap(),
        true
    );
    mixer.call("stop", &json!([se["id"]])).unwrap();
    mixer.call("stop", &json!([voice["id"]])).unwrap();
    assert_eq!(
        mixer.call("transition", &json!(["different"])).unwrap(),
        json!([bgm["id"]])
    );
    assert_eq!(
        mixer.call("transition", &json!(["music", true])).unwrap(),
        json!([bgm["id"]])
    );
}

#[test]
fn stopped_effect_releases_capacity_and_pending_music_can_resume() {
    let mut mixer = Mixer::default();
    let previous = mixer
        .call("begin", &json!(["bgm", "music-playing", true]))
        .unwrap();
    mixer
        .call("begin", &json!(["voice", "line", true]))
        .unwrap();
    let first = mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    for _ in 1..5 {
        mixer.call("begin", &json!(["se", "effect", true])).unwrap();
    }
    assert_eq!(
        mixer.call("begin", &json!(["se", "effect", true])).unwrap()["dropped"],
        true
    );
    mixer.call("stop", &json!([first["id"]])).unwrap();
    assert!(mixer.call("begin", &json!(["se", "effect", true])).unwrap()["id"].is_u64());
    let waiting = mixer
        .call("begin", &json!(["bgm", "music", false]))
        .unwrap();
    assert_eq!(waiting["pending"], true);
    assert_eq!(waiting["stop"], previous["id"]);
    mixer.call("transition", &json!([null])).unwrap();
    assert_eq!(
        mixer
            .call("begin", &json!(["bgm", "music", false]))
            .unwrap()["duplicate"],
        true
    );
    // Re-selecting the old recording during a suspended switch must start it again.
    assert!(
        mixer
            .call("begin", &json!(["bgm", "music-playing", true]))
            .unwrap()["id"]
            .is_u64()
    );
    assert_eq!(
        mixer
            .call("begin", &json!(["bgm", "music", false]))
            .unwrap()["pending"],
        true
    );
    mixer.call("clearPending", &json!([])).unwrap();
    assert!(mixer.call("begin", &json!(["bgm", "music", true])).unwrap()["id"].is_u64());
}
