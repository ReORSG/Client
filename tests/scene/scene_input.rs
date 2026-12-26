use reorsg_client::ui::input::Input;
use serde_json::json;

#[test]
fn only_matching_pointer_in_same_scene_can_activate() {
    let mut input = Input::default();
    assert_eq!(
        input.call("press", &json!([1, ["ui.button.a"]])).unwrap(),
        true
    );
    assert_eq!(input.call("available", &json!([false, 0])).unwrap(), false);
    assert_eq!(
        input.call("press", &json!([2, ["ui.button.b"]])).unwrap(),
        false
    );
    assert!(
        input
            .call("release", &json!([2, false, true, true]))
            .unwrap()
            .is_null()
    );
    assert!(!input.call("pointer", &json!([])).unwrap().is_null());
    assert_eq!(
        input
            .call("release", &json!([1, false, false, true]))
            .unwrap()["valid"],
        false
    );
    assert!(input.call("pointer", &json!([])).unwrap().is_null());
    input.call("press", &json!([1, ["ui.button.a"]])).unwrap();
    assert!(
        input
            .call("move", &json!([2, false, false]))
            .unwrap()
            .is_null()
    );
    assert!(
        input
            .call("move", &json!([1, true, true]))
            .unwrap()
            .is_null()
    );
    assert_eq!(
        input.call("move", &json!([1, true, false])).unwrap(),
        json!({"id":1,"ref":"ui.button.a"})
    );
    assert!(
        input
            .call("release", &json!([1, false, true, true]))
            .unwrap()
            .is_null()
    );
    input.call("press", &json!([1, ["ui.button.a"]])).unwrap();
    assert_eq!(
        input
            .call("release", &json!([1, false, true, true]))
            .unwrap()["valid"],
        true
    );
    assert!(
        input
            .call("release", &json!([1, false, true, true]))
            .unwrap()
            .is_null()
    );
}

#[test]
fn overlapping_hits_and_cancel_cannot_activate() {
    let mut input = Input::default();
    assert_eq!(
        input
            .call(
                "press",
                &json!([1, ["ui.button.a", "1/ui.button.a", "2/ui.toggle button.a"]])
            )
            .unwrap(),
        true
    );
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "2/ui.toggle button.a"
    );
    assert_eq!(
        input
            .call(
                "press",
                &json!([1, ["ui.button.a", ["1/ui.button.a", false]]])
            )
            .unwrap(),
        false
    );
    assert_eq!(
        input
            .call("press", &json!([1, ["background.main", "ui.button.a"]]))
            .unwrap(),
        true
    );
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "ui.button.a"
    );
    assert_eq!(
        input
            .call("press", &json!([1, ["background.main"]]))
            .unwrap(),
        true
    );
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "background.main"
    );
    assert_eq!(
        input
            .call("press", &json!([1, ["ui.button.a", "ui.toggle button.b"]]))
            .unwrap(),
        false
    );
    input.call("press", &json!([1, ["ui.button.a"]])).unwrap();
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "ui.button.a"
    );
    assert!(
        input
            .call("release", &json!([1, false, true, true]))
            .unwrap()
            .is_null()
    );
}

#[test]
fn title_background_is_a_fallback_when_no_button_was_hit() {
    let mut input = Input::default();
    assert_eq!(input.call("press", &json!([1, [], false])).unwrap(), false);
    assert_eq!(
        input
            .call(
                "press",
                &json!([1, ["ui.button.a", "ui.toggle button.b"], true])
            )
            .unwrap(),
        false
    );
    assert_eq!(
        input
            .call("press", &json!([1, ["ui.button.a"], true]))
            .unwrap(),
        true
    );
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "ui.button.a"
    );
    assert_eq!(
        input
            .call("press", &json!([1, [["ui.button.a", false]], true]))
            .unwrap(),
        false
    );
    assert_eq!(
        input
            .call(
                "press",
                &json!([1, [["ui.button.a", false], ["ui.button.b", true]], true])
            )
            .unwrap(),
        true
    );
    assert_eq!(
        input.call("cancel", &json!([])).unwrap()["ref"],
        "ui.button.b"
    );
    assert_eq!(input.call("press", &json!([1, [], true])).unwrap(), true);
    let released = input
        .call("release", &json!([1, false, true, true]))
        .unwrap();
    assert_eq!(released["pointer"]["ref"], "start_game");
    assert_eq!(released["valid"], true);
}
