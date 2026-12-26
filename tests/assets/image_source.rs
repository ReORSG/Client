use reorsg_client::assets::image_source::{dispatch, mime};
use serde_json::json;

#[test]
fn atlas_source_rejects_invalid_storage_and_ambiguous_textures() {
    let source = json!({"type":"plist_sprite","plist":"./assets/a.plist","sprite":"frame"});
    assert!(dispatch("source", &json!([source])).is_ok());
    for texture in [
        json!(null),
        json!("unknown"),
        json!(1),
        json!("embedded"),
        json!("external"),
    ] {
        let mut invalid = source.clone();
        invalid["texture"] = texture;
        assert!(dispatch("source", &json!([invalid])).is_err());
    }
    assert!(dispatch("select_external", &json!([[]])).is_err());
    assert!(dispatch("select_external", &json!([["a.png", "a.jpg"]])).is_err());
    assert_eq!(
        dispatch("select_external", &json!([["a.png", "a.png"]])).unwrap(),
        "a.png"
    );
}

#[test]
fn image_signature_and_atlas_crop_must_match_source() {
    assert_eq!(
        mime("png", &[137, 80, 78, 71, 13, 10, 26, 10]),
        Ok("image/png")
    );
    assert!(mime("jpg", &[137, 80, 78, 71, 13, 10, 26, 10]).is_err());
    assert!(mime("png", &[137, 80]).is_err());
    let extent = json!([10, 10]);
    assert!(dispatch("check_extent", &json!([extent, 10, 10])).is_ok());
    assert!(dispatch("check_extent", &json!([extent, 9, 10])).is_err());
}
