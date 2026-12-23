use reorsg_client::ui::runtime::Runtime;
use reorsg_client::ui::scene::{Scene, Transition};
use reorsg_client::ui::view::View;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

fn parse_fixture(scene: &Value, name: &str) -> Result<Scene, String> {
    let mut wire = scene.clone();
    scene_logic::document::encode_scene_asset_references(&mut wire, |_| Ok("a".repeat(64)))?;
    Scene::parse(&wire.to_string(), name)
}

fn visual_states(names: [&str; 2]) -> Value {
    let image = json!({
        "file":"./assets/test_button.png",
        "uv":{"u0":0,"v0":0,"u1":1,"v1":1}
    });
    json!({names[0]:image.clone(), names[1]:image})
}

#[test]
fn scene_animation_clock_retains_each_assets_activation_time() {
    let mut view = View::default();
    assert_eq!(
        view.call("animationTime", &json!(["animation.a", 100]))
            .unwrap(),
        json!({"first":true,"seconds":0.0})
    );
    assert_eq!(
        view.call("animationTime", &json!(["animation.b", 350]))
            .unwrap(),
        json!({"first":true,"seconds":0.0})
    );
    assert_eq!(
        view.call("animationTime", &json!(["animation.a", 600]))
            .unwrap(),
        json!({"first":false,"seconds":0.5})
    );
    assert_eq!(
        view.call("animationTime", &json!(["animation.b", 600]))
            .unwrap(),
        json!({"first":false,"seconds":0.25})
    );
    view.call("animationForeground", &json!([false, 650]))
        .unwrap();
    assert_eq!(
        view.call("animationTime", &json!(["animation.a", 1600]))
            .unwrap(),
        json!({"first":false,"seconds":0.55})
    );
    view.call("animationForeground", &json!([true, 1650]))
        .unwrap();
    assert_eq!(
        view.call("animationTime", &json!(["animation.b", 1700]))
            .unwrap(),
        json!({"first":false,"seconds":0.35})
    );
}

#[test]
fn scene_validates_labels_on_embedded_assets_and_rejects_background_labels() {
    let label = json!({
        "text":"開始", "offset_x":0, "offset_y":5,
        "font":"ui.ttf", "font_size":24, "color":"#FFFFFFFF"
    });
    let mut scene = json!({"version":2,"scene":"user/home","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"window":{},"button":{},"toggle button":{"menu":{
            "state":visual_states(["off", "on"]),"events":[
            {"type":"show","asset":{"group":"image","name":"label","layer":1,
                "critical":false,"prefetch":false,"data":{"texts":[label.clone()]}}}
        ]}}}
    },"asset_order":["ui.toggle button.menu"],"critical":[],"prefetch":[]});
    assert!(parse_fixture(&scene, "user/home").is_ok());
    let mut bad_font = scene.clone();
    bad_font["assets"]["ui"]["toggle button"]["menu"]["events"][0]["asset"]["data"]["texts"][0]["font"] =
        json!("./assets/fonts/ui.png");
    let error = parse_fixture(&bad_font, "user/home").err().unwrap();
    assert!(error.contains("ui.image.label") && error.contains("FontPath"));
    scene["assets"]["background"]["main"] = json!({"texts":[label]});
    let error = parse_fixture(&scene, "user/home").err().unwrap();
    assert!(error.contains("background.main") && error.contains("InvalidOwner"));
}

#[test]
fn exclusive_toggle_plan_does_not_commit_the_visibility_change() {
    let mut first = json!({"px":0,"py":0,"sx":1,"sy":1,"rotate":0,"default":"on","group":"tab"});
    let image = json!({"px":0,"py":0,"sx":1,"sy":1,"rotate":0});
    let mut second = first.clone();
    second["default"] = json!("off");
    second["events"] = json!([{"type":"show","asset":{
        "group":"image","name":"second","layer":1,"critical":true,"prefetch":false,"data":image
    }}]);
    first["events"] = json!([{"type":"show_existing","target":"ui.image.first"}]);
    let scene = json!({
        "version":2, "scene":"user/home",
        "assets":{"bgm":{},"se":{},"background":{},"animation":{},"ui":{
            "toggle button":{"a":first,"b":second}, "image":{"first":image}, "button":{}, "window":{}
        }},
        "asset_order":["ui.image.first","ui.toggle button.a","ui.toggle button.b"],
        "critical":[],"prefetch":[]
    });
    let mut view = View::default();
    view.call("initialize", &json!([scene])).unwrap();
    let before = view.snapshot();
    assert_eq!(
        before["order"],
        json!([
            "ui.image.first",
            "ui.image.second",
            "ui.toggle button.a",
            "ui.toggle button.b"
        ])
    );
    let target = json!(["ui.toggle button.b"]);
    assert_eq!(
        view.call("togglePlan", &target).unwrap(),
        json!(["ui.image.second"])
    );
    assert_eq!(view.snapshot(), before);
    assert_eq!(
        view.call(
            "toggle",
            &json!([
                "ui.toggle button.b",
                [["ui.image.second", ["./assets/second.png"]]]
            ])
        )
        .unwrap(),
        true
    );
    assert_eq!(
        view.call("visibility", &json!([])).unwrap()["visible"],
        json!([
            ["ui.image.first", false],
            ["ui.image.second", true],
            ["ui.toggle button.a", true],
            ["ui.toggle button.b", true]
        ])
    );
}

#[test]
fn scroll_commands_are_atomic_and_disabled_axes_do_not_move_content() {
    let scene = json!({
        "version":2, "scene":"user/home",
        "assets": {"bgm": {}, "se": {}, "animation": {}, "background": {}, "ui": {
            "button": {}, "toggle button": {}, "window": {},
            "image": {"item": {"px":0,"py":0,"sx":1,"sy":1,"rotate":0}}
        }},
        "asset_order": ["ui.image.item"], "critical": [], "prefetch": [],
        "scroll_groups": {"items": {"px":7,"py":9,"width":100,"height":80,
            "scroll_x":true,"scroll_y":false,"members":["ui.image.item"]}}
    });
    let mut view = View::default();
    view.call("initialize", &json!([scene])).unwrap();
    let before = view.snapshot();
    assert!(
        view.call(
            "events",
            &json!([[
                {"type":"hide_scroll_group","group":"items"},
                {"type":"show_scroll_group","group":"items"}
            ]])
        )
        .is_err()
    );
    assert_eq!(view.snapshot(), before);
    let toggle = json!([[{"type":"toggle_scroll_group","group":"items"}]]);
    view.call("events", &toggle).unwrap();
    assert_eq!(view.snapshot()["overrides"]["items"], false);
    view.call("events", &toggle).unwrap();
    assert_eq!(view.snapshot()["overrides"]["items"], true);

    view.call("scroll", &json!(["items", 300, 80])).unwrap();
    let node = view
        .call(
            "scrollNode",
            &json!(["ui.image.item", {"matrix":[1,0,0,1,20,30]}]),
        )
        .unwrap();
    assert_eq!(node["matrix"], json!([1, 0, 0, 1, -280.0, 30.0]));
    assert_eq!(
        node["clip"],
        json!({"x":-43.0,"y":-31.0,"width":100.0,"height":80.0})
    );
}

#[test]
fn title_removes_gameplay_buttons_and_their_scene_references() {
    let mut scene = json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"window":{},"toggle button":{},"button":{
            "draw":{"state":visual_states(["idle", "on push"]),"transition":{"mode":"normal","scene":"gacha/gacha_top"}},
            "manage":{"state":visual_states(["idle", "on push"]),"transition":{"mode":"normal","scene":"user/unit/hub_top"}},
            "sign_in":{"state":visual_states(["idle", "on push"]),"transition":{"mode":"normal","scene":"login"}}
        }}
    },"asset_order":["ui.button.draw","ui.button.manage","ui.button.sign_in"],
      "critical":["ui.button.draw"],"prefetch":["ui.button.draw"],
      "scroll_groups":{"menu":{"members":["ui.button.draw","ui.button.sign_in"]}}});
    scene["assets"]["ui"]["button"]["draw"]["state"]["idle"]["file"] = json!("./assets/hidden.png");
    let initial = reorsg_client::assets::browser_policy::dispatch(
        "resolvedSceneResourceReferences",
        &json!([scene.to_string(), "title"]),
    )
    .unwrap();
    assert!(
        initial["files"]
            .as_array()
            .unwrap()
            .contains(&json!("./assets/hidden.png"))
    );
    let parsed = parse_fixture(&scene, "title").unwrap();
    assert!(!parsed.assets.ui.button.contains_key("draw"));
    assert!(!parsed.assets.ui.button.contains_key("manage"));
    assert!(parsed.assets.ui.button.contains_key("sign_in"));
    assert_eq!(parsed.asset_order, ["ui.button.sign_in"]);
    assert!(parsed.critical.is_empty());
    assert!(parsed.prefetch.is_empty());
    assert_eq!(
        parsed.scroll_groups["menu"]["members"],
        json!(["ui.button.sign_in"])
    );
    scene["scene"] = json!("user/home");
    let parsed = parse_fixture(&scene, "user/home").unwrap();
    assert!(parsed.assets.ui.button.contains_key("draw"));
    assert_eq!(
        parsed.assets.ui.button["manage"]["transition"]["scene"],
        "user/unit/hub_top"
    );
}

#[test]
fn title_removes_event_created_gameplay_buttons_before_route_validation() {
    let submenu = json!({"state":visual_states(["off", "on"]),"events":[
        {"type":"show","asset":{"group":"button","name":"draw","layer":3,"critical":false,"prefetch":false,"data":{
            "state":visual_states(["idle", "on push"]),
            "transition":{"mode":"conditional","routes":[{"condition":"allowed","scene":"gacha/gacha_top"}]}
        }}},
        {"type":"show","asset":{"group":"button","name":"login","layer":4,"critical":false,"prefetch":false,"data":{
            "state":visual_states(["idle", "on push"]),"transition":{"mode":"normal","scene":"login"}
        }}}
    ]});
    let mut scene = json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"window":{},"button":{"shortcut":{
            "state":visual_states(["idle", "on push"]),"transition":{"mode":"normal","scene":"gacha/gacha_top"}
        }},"toggle button":{"menu":{"state":visual_states(["off", "on"]),"events":[
            {"type":"hide","target":"ui.button.shortcut"},
            {"type":"hide","target":"ui.button.draw"},
            {"type":"show","asset":{"group":"toggle button","name":"submenu","layer":2,"critical":false,"prefetch":false,"data":submenu}}
        ]}}}
    },"asset_order":["ui.button.shortcut","ui.toggle button.menu"],"critical":[],"prefetch":[],
        "scroll_groups":{"menu":{"members":["ui.button.draw","ui.button.login"]}}});
    let parsed = parse_fixture(&scene, "title").unwrap();
    let events = parsed.assets.ui.toggle["menu"]["events"]
        .as_array()
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["asset"]["layer"], 1);
    let children = events[0]["asset"]["data"]["events"].as_array().unwrap();
    assert_eq!(children.len(), 1);
    assert_eq!(children[0]["asset"]["name"], "login");
    assert_eq!(children[0]["asset"]["layer"], 2);
    assert_eq!(
        parsed.scroll_groups["menu"]["members"],
        json!(["ui.button.login"])
    );
    let mut invalid = scene.clone();
    invalid["assets"]["ui"]["toggle button"]["menu"]["events"][2]["asset"]["data"]["events"][0]["asset"]
        ["layer"] = json!(4);
    assert!(parse_fixture(&invalid, "title").is_err());
    scene["scene"] = json!("user/home");
    let parsed = parse_fixture(&scene, "user/home").unwrap();
    assert_eq!(
        parsed.assets.ui.toggle["menu"]["events"][2]["asset"]["data"]["events"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn scene_accepts_multiple_bgm_registrations_and_chooses_the_first_true_route() {
    let mut scene = json!({"version":2,"scene":"title",
        "assets":{"bgm":{"one":{"file":"./assets/audio/one.hca"}},"se":{},"background":{},"animation":{},
          "ui":{"image":{},"button":{},"toggle button":{},"window":{}}},
        "asset_order":[],"critical":[],"prefetch":[]});
    assert!(parse_fixture(&scene, "title").is_ok());
    assert_eq!(
        reorsg_client::ui::scene::select_bgm(&scene["assets"]["bgm"], None).unwrap(),
        "bgm.one"
    );
    scene["assets"]["bgm"]["two"] = json!({"file":"./assets/audio/two.hca"});
    assert!(parse_fixture(&scene, "title").is_ok());
    let bgm = &scene["assets"]["bgm"];
    assert_eq!(
        reorsg_client::ui::scene::select_bgm(bgm, None).unwrap(),
        json!(null)
    );
    assert_eq!(
        reorsg_client::ui::scene::select_bgm(bgm, Some("two")).unwrap(),
        "bgm.two"
    );
    assert!(reorsg_client::ui::scene::select_bgm(bgm, Some("unknown")).is_err());
    scene["assets"]["se"]["confirm"] = json!({"file":"./assets/audio/confirm.hca"});
    assert!(parse_fixture(&scene, "title").is_ok());
    scene["assets"]["se"]["confirm"]["file"] = json!("./assets/../confirm.hca");
    let error = parse_fixture(&scene, "title").err().unwrap();
    assert!(error.contains("Invalid selected asset path"));
    scene["assets"]["se"] = json!({});
    scene["assets"]["bgm"]["two"]["file"] = json!("./assets/../two.hca");
    assert!(parse_fixture(&scene, "title").is_err());

    let transition: Transition = serde_json::from_value(json!({"mode":"conditional","routes":[
        {"condition":"first","scene":"user/home"},{"condition":"second","scene":"options"}
    ]}))
    .unwrap();
    let first_only = BTreeMap::from([("first".into(), true)]);
    assert_eq!(
        transition.resolve(&first_only).unwrap().as_deref(),
        Some("user/home")
    );
    let all_false = BTreeMap::from([("first".into(), false), ("second".into(), false)]);
    assert_eq!(transition.resolve(&all_false).unwrap(), None);
}

#[test]
fn transition_tickets_and_activation_gates_reject_repetition() {
    let mut state = Runtime::default();
    assert!(
        state
            .call(
                "setIndex",
                &json!([{"scenes":[{"scene_name":"title","scene_id":1,"path":"./assets/scene/title.json"}]},{"title":"000000000001"}])
            )
            .is_err()
    );
    state
        .call(
            "setIndex",
            &json!([{"scenes":[{"scene_name":"title","scene_id":187_957_198_079_504u64,"path":"./assets/scene/title.json"}]}]),
        )
        .unwrap();
    assert_eq!(
        state
            .call(
                "setIndex",
                &json!([{"scenes":[
                    {"scene_name":"title","scene_id":187_957_198_079_504u64,"path":"./assets/scene/title.json"},
                    {"scene_name":"title","scene_id":187_957_198_079_504u64,"path":"./assets/scene/other/title.json"}
                ]}])
            )
            .unwrap_err(),
        "invalid Scene path"
    );
    assert_eq!(
        state.call("index", &json!([])).unwrap(),
        json!([["title", 187_957_198_079_504u64]])
    );
    state.call("beginActivation", &json!([1])).unwrap();
    assert!(state.call("beginActivation", &json!([2])).is_err());
    let ticket = state
        .call("beginTransition", &json!(["title", "version", 0]))
        .unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state.call("finishTransition", &json!([ticket])).unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state.call("finishActivation", &json!([])).unwrap();
    assert!(state.call("beginActivation", &json!([1])).is_err());
    state.call("beginActivation", &json!([2])).unwrap();
    state.call("beginAction", &json!([true])).unwrap();
    assert_eq!(state.call("jsonOwnsTransition", &json!([])).unwrap(), true);
    assert!(state.call("completeAction", &json!([true, false])).is_err());
    assert_eq!(state.call("jsonOwnsTransition", &json!([])).unwrap(), false);
    state.call("beginAction", &json!([true])).unwrap();
    assert_eq!(
        state.call("completeAction", &json!([true, true])).unwrap(),
        true
    );
    state.call("beginAction", &json!([true])).unwrap();
    state.call("delegateAction", &json!([])).unwrap();
    assert!(state.call("delegateAction", &json!([])).is_err());
    assert_eq!(
        state.call("completeAction", &json!([true, true])).unwrap(),
        false
    );
    state.call("beginAction", &json!([false])).unwrap();
    assert!(state.call("delegateAction", &json!([])).is_err());
    assert_eq!(
        state.call("completeAction", &json!([true, true])).unwrap(),
        false
    );
    state.call("setJsonOwnsTransition", &json!([true])).unwrap();
    assert!(
        state
            .call("beginTransition", &json!(["title", "version", 0]))
            .is_err()
    );
    state
        .call("setJsonOwnsTransition", &json!([false]))
        .unwrap();
    let current = state
        .call("beginTransition", &json!(["title", "version", 0]))
        .unwrap();
    assert!(state.call("finishTransition", &json!([ticket])).is_err());
    assert_eq!(state.call("isPending", &json!([current])).unwrap(), true);
    let identity = json!({"version":"version","generation":0});
    let critical = json!(["background.main"]);
    assert_eq!(
        state.call("finishTransition", &json!([current, true])),
        Err("Scene preparation is not verified")
    );
    for (prepared, ready, expected) in [
        ("title", json!([]), false),
        ("other", critical.clone(), false),
        ("title", critical.clone(), true),
    ] {
        assert_eq!(
            state
                .call(
                    "verifyPrepared",
                    &json!([current, prepared, identity, critical, ready])
                )
                .unwrap(),
            expected
        );
    }
    for updated in [
        json!({"version":"other","generation":0}),
        json!({"version":"version","generation":1}),
    ] {
        assert_eq!(
            state.call(
                "verifyPrepared",
                &json!([current, "title", updated, critical, critical])
            ),
            Err("stale Scene completion")
        );
    }
    assert_eq!(
        state.call(
            "verifyPrepared",
            &json!([ticket, "title", identity, critical, critical])
        ),
        Err("stale Scene completion")
    );
    assert_eq!(state.call("isPending", &json!([current])).unwrap(), true);
    assert_eq!(
        state.call("finishTransition", &json!([current, true])),
        Err("Scene preparation is not verified")
    );
    assert_eq!(
        state.call(
            "verifyPrepared",
            &json!([current, "title", identity, critical, critical])
        ),
        Ok(json!(true))
    );
    assert_eq!(
        state.call("finishTransition", &json!([current, true])),
        Ok(json!(null))
    );
    assert_eq!(state.call("loading", &json!([])), Ok(json!(false)));
}

#[test]
fn quest_admission_can_continue_once_after_the_loading_scene_commits() {
    let mut state = Runtime::default();
    let scenes = ["loading", "quest/quest_battle", "quest/quest_select"].map(|name| {
        let digest = Sha256::digest(name);
        let mut bytes = [0; 8];
        bytes[2..].copy_from_slice(&digest[..6]);
        json!({"scene_name":name,"scene_id":u64::from_be_bytes(bytes),"path":format!("./assets/scene/{name}.json")})
    });
    state.call("setIndex", &json!([{"scenes":scenes}])).unwrap();
    let verify = |state: &mut Runtime, ticket: &serde_json::Value| {
        assert_eq!(
            state.call(
                "verifyPrepared",
                &json!([ticket, ticket["name"], ticket, [], []])
            ),
            Ok(json!(true))
        );
    };
    for (id, committed) in [(1, false), (2, true)] {
        state.call("beginActivation", &json!([id])).unwrap();
        let loading = state
            .call("beginTransition", &json!(["loading", "version", 1]))
            .unwrap();
        if committed {
            verify(&mut state, &loading);
        }
        state
            .call("finishTransition", &json!([loading, committed]))
            .unwrap();
        let battle = json!(["quest/quest_battle", "version", 1, true]);
        assert!(
            state
                .call(
                    "beginTransition",
                    &json!(["quest/quest_battle", "version", 1])
                )
                .is_err()
        );
        let result = state.call("beginTransition", &battle);
        assert_eq!(result.is_ok(), committed);
        if let Ok(ticket) = result {
            verify(&mut state, &ticket);
            state
                .call("finishTransition", &json!([ticket, true]))
                .unwrap();
            assert!(state.call("beginTransition", &battle).is_err());
            let origin = json!(["quest/quest_select", "version", 1, "return"]);
            let ticket = state.call("beginTransition", &origin).unwrap();
            verify(&mut state, &ticket);
            state
                .call("finishTransition", &json!([ticket, true]))
                .unwrap();
            assert!(state.call("beginTransition", &origin).is_err());
        }
        state.call("finishActivation", &json!([])).unwrap();
    }
}

#[test]
fn hidden_event_buttons_require_valid_scene_routes_before_they_are_shown() {
    let mut scene = json!({"version":2,"scene":"title","assets":{
        "bgm":{},"se":{},"background":{},"animation":{},
        "ui":{"image":{},"button":{},"window":{},"toggle button":{"parent":{
            "default":"off","state":visual_states(["off", "on"]),
            "events":[{"type":"show","asset":{"group":"button","name":"revealed",
                "layer":1,"critical":false,"prefetch":false,"data":{
                    "state":visual_states(["idle", "on push"]),"transition":{"mode":"conditional","routes":[
                    {"condition":"ready","scene":"title"}
                ]}}
            }}]
        }}}
    },"asset_order":["ui.toggle button.parent"],"critical":[],"prefetch":[]});
    let mut state = Runtime::default();
    state
        .call(
            "setIndex",
            &json!([{"scenes":[{
                "scene_name":"title","scene_id":187_957_198_079_504u64,"path":"./assets/scene/title.json"
            }]}]),
        )
        .unwrap();
    assert!(parse_fixture(&scene, "title").is_ok());
    let mut unsupported = scene.clone();
    unsupported["version"] = json!(1);
    assert_eq!(
        state.call("transitionIssue", &json!([unsupported, ["ready"]])),
        Err("Invalid Scene routes input")
    );
    assert_eq!(
        state.call("transitionIssue", &json!([scene, ["ready", false]])),
        Err("Invalid Scene condition registry")
    );
    let issue = state.call("transitionIssue", &json!([scene, []])).unwrap();
    assert_eq!(issue["reference"], "ui.button.revealed");
    assert_eq!(issue["missingCondition"], true);
    assert!(
        state
            .call("transitionIssue", &json!([scene, ["ready"]]))
            .unwrap()
            .is_null()
    );
    let routes = &mut scene["assets"]["ui"]["toggle button"]["parent"]["events"][0]["asset"]["data"]
        ["transition"]["routes"];
    routes[0]["scene"] = json!("missing");
    let parsed = parse_fixture(&scene, "title").unwrap();
    let issue = state.transition_issue(&parsed, None).unwrap();
    assert_eq!(issue["missingScene"], true);
    assert_eq!(issue["missingCondition"], false);
    let issue = state.call("transitionIssue", &json!([scene, []])).unwrap();
    assert_eq!(issue["missingScene"], true);
    assert_eq!(issue["missingCondition"], true);
    scene["assets"]["ui"]["toggle button"]["parent"]["events"][0]["asset"]["data"]["transition"] = json!({
        "mode":"conditional","routes":[{"condition":"invalid condition","scene":"title"}]
    });
    assert!(
        parse_fixture(&scene, "title")
            .err()
            .unwrap()
            .contains("ui.button.revealed: invalid conditional route")
    );
}
