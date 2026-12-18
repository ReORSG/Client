use reorsg_client::assets::static_sources::StaticSources;

#[test]
fn static_sources_reject_malformed_json_and_missing_scene_files() {
    let mut sources = StaticSources::default();
    assert_eq!(
        sources.insert("broken.json", b"{")["error"],
        "invalid_json_or_encoding"
    );
    let mut sources = StaticSources::default();
    sources.insert("runtime_config.json", br#"{"entry_scene":"title"}"#);
    sources.insert(
        "assets/scene/scene_index.json",
        br#"{"scenes":[{"scene_name":"title","scene_id":1,"path":"./assets/scene/start/title.json"}]}"#,
    );
    assert_eq!(sources.finish()["error"], "unresolved_scene");
    assert_eq!(sources.finish()["path"], "assets/scene/scene_index.json");
}

#[test]
fn startup_requires_title_scene_and_fixed_entry() {
    let mut sources = StaticSources::default();
    sources.insert("runtime_config.json", br#"{}"#);
    sources.insert("assets/scene/scene_index.json", br#"{"scenes":[]}"#);
    assert_eq!(sources.finish()["ok"], false);
    sources.insert("runtime_config.json", b"\xef\xbb\xbf{\"entry_scene\":null}");
    assert_eq!(sources.finish()["ok"], false);
    let scene = serde_json::json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"button":{},"toggle button":{},"window":{}}},
        "asset_order":[],"critical":[],"prefetch":[]});
    assert_eq!(
        sources.insert(
            "assets/scene/start/title.json",
            scene.to_string().as_bytes()
        )["ok"],
        true
    );
    sources.insert("runtime_config.json", br#"{"entry_scene":"title"}"#);
    assert_eq!(sources.finish()["ok"], false);
    sources.insert(
        "assets/scene/scene_index.json",
        br#"{"scenes":[{"scene_name":"title","scene_id":1,"path":"./assets/scene/start/title.json"}]}"#,
    );
    assert_eq!(sources.finish()["ok"], true);
    sources.declare_missing_scene("assets/scene/menu/home.json");
    sources.insert(
        "assets/scene/scene_index.json",
        br#"{"scenes":[{"scene_name":"title","scene_id":1,"path":"./assets/scene/start/title.json"},{"scene_name":"title","scene_id":1,"path":"./assets/scene/start/title.json"}]}"#,
    );
    assert_eq!(sources.finish()["error"], "unresolved_scene");
    sources.insert(
        "assets/scene/scene_index.json",
        br#"{"scenes":[{"scene_name":"title","scene_id":1,"path":"./assets/scene/start/title.json"},{"scene_name":"home","scene_id":2,"path":"./assets/scene/menu/home.json"}]}"#,
    );
    assert_eq!(sources.finish()["ok"], true);
    assert_eq!(
        sources.insert("assets/scene/start/title.json", b"{")["ok"],
        false
    );
    assert_eq!(sources.finish()["path"], "assets/scene/start/title.json");
    sources.insert(
        "assets/scene/start/title.json",
        scene.to_string().as_bytes(),
    );
    sources.declare_missing_scene("assets/scene/start/title.json");
    assert_eq!(sources.finish()["path"], "assets/scene/start/title.json");
    sources.insert(
        "assets/scene/start/title.json",
        scene.to_string().as_bytes(),
    );
    sources.insert(
        "game_assets_source.json",
        br#"{"schema_version":2,"commit_sha":"bad","release_tag":"test"}"#,
    );
    assert_eq!(sources.finish()["error"], "invalid_release_source");
    sources.insert(
        "game_assets_source.json",
        br#"{"schema_version":2,"commit_sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","release_tag":"test"}"#,
    );
    assert_eq!(sources.finish()["ok"], true);
    for config in [
        br#"{}"#.as_slice(),
        br#"{"entry_scene":null}"#,
        br#"{"entry_scene":"home"}"#,
    ] {
        sources.insert("runtime_config.json", config);
        assert_eq!(sources.finish()["ok"], false);
    }
}
