use reorsg_client::presentation::{
    animation::{easing, multiply},
    animation_assets::dispatch as animation_assets,
    animation_source::parse,
};
use serde_json::{Value, json};

#[test]
fn display_model_checks_fingerprints_before_reporting_an_armature_mismatch() {
    let saved = json!({"fingerprint":"a".repeat(64), "structureSha256":"b".repeat(64), "armatureName":"idle"});
    let mut inspected = json!({"fingerprint":"a".repeat(64), "structureSha256":"b".repeat(64), "armatures":["idle"]});
    let check = |inspected: &Value| {
        animation_assets("displayModelCompatibility", &json!([saved, inspected])).unwrap()
    };
    assert!(check(&inspected).is_null());
    inspected["armatures"] = json!(["run"]);
    assert_eq!(check(&inspected), "display_model_armature_missing");
    inspected["structureSha256"] = json!("c".repeat(64));
    assert_eq!(check(&inspected), "display_model_fingerprint_changed");
    inspected["structureSha256"] = json!("malformed");
    assert_eq!(check(&inspected), "display_model_fingerprint_changed");
}

#[test]
fn affine_composition_and_easing_preserve_endpoints() {
    assert_eq!(
        multiply(
            [2.0, 0.0, 0.0, 3.0, 10.0, 20.0],
            [1.0, 0.0, 0.0, 1.0, 5.0, 7.0]
        ),
        [2.0, 0.0, 0.0, 3.0, 20.0, 41.0]
    );
    for code in 1..=12 {
        assert!(easing(f64::from(code), 0.0).abs() < 1e-12);
        assert!((easing(f64::from(code), 1.0) - 1.0).abs() < 1e-12);
    }
    assert_eq!(easing(4.0, 0.5), 0.25);
}

#[test]
fn affine_batches_match_individual_composition_in_input_order() {
    use reorsg_client::presentation::animation::dispatch;
    use serde_json::json;

    let pairs = json!([
        [[2, 0, 0, 3, 10, 20], [1, 0, 0, 1, 5, 7]],
        [[0, 1, -1, 0, 0, 2], [-1, 0, 0, 2, -5, 8]]
    ]);
    let singles = pairs
        .as_array()
        .unwrap()
        .iter()
        .map(|pair| dispatch("multiply", pair).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        dispatch("multiplyBatch", &json!([pairs])),
        Ok(json!(singles))
    );
    assert_eq!(dispatch("multiplyBatch", &json!([[]])), Ok(json!([])));
    assert!(dispatch("multiplyBatch", &json!([[pairs[0], [[0], []]]])).is_err());
}

#[test]
fn invalid_bone_graph_is_rejected_before_evaluation() {
    assert!(
        parse(br#"{"armature_data":[{"name":"a","bone_data":[{"name":"b","parent":"b"}]}]}"#)
            .is_err()
    );
    let model = parse(
        br#"{"armature_data":[{"name":"a","bone_data":[{"name":"b","parent":"c"},{"name":"c"}]}]}"#,
    )
    .unwrap();
    assert_eq!(model["armatures"][0]["order"], serde_json::json!([1, 0]));
}
