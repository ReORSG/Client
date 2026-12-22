use reorsg_client::ui::view::View;
use serde_json::{Value, json};

fn scene() -> Value {
    let toggle = |default| json!({"px":0,"py":0,"sx":1,"sy":1,"rotate":0,"default":default,"group":"choice"});
    json!({"version":2,"scene":"user/home","assets":{"ui":{"image":{},"button":{},"window":{},"toggle button":{"a":toggle("on"),"b":toggle("off")}},"animation":{},"background":{},"bgm":{},"se":{}},"asset_order":["ui.toggle button.a","ui.toggle button.b"],"critical":[],"prefetch":[],"scroll_groups":{"list":{"px":0,"py":0,"width":100,"height":80,"scroll_x":true,"scroll_y":false,"members":[]}}})
}
#[test]
fn scene_view_rejects_invalid_envelopes_at_each_entry_point() {
    for (field, invalid) in [("version", json!(1)), ("scene", json!("../invalid"))] {
        let mut definition = scene();
        definition[field] = invalid;
        assert_eq!(
            View::validate_definition(&definition),
            Err("Invalid Scene document")
        );
        assert_eq!(
            View::critical_bindings(&definition),
            Err("Invalid Scene document")
        );
        assert_eq!(
            View::default().call("initialize", &json!([definition])),
            Err("Invalid Scene document")
        );
    }
}

#[test]
fn exclusive_toggles_and_scroll_events_are_atomic() {
    let mut definition = scene();
    let reference = "ui.toggle button.a";
    definition["assets"]["ui"]["toggle button"]["a"]["flip_x"] = json!(true);
    definition["assets"]["ui"]["toggle button"]["a"]["texts"] = json!([{"text":"Label","offset_x":3,"offset_y":2,"font":"ui.ttf","font_size":24,"color":"#FFFFFFFF"}]);
    definition["scroll_groups"]["list"]["members"] = json!([reference]);
    definition["assets"]["ui"]["button"]["close"] = json!({
        "px":0,"py":0,"sx":1,"sy":1,"rotate":0,
        "events":[{"type":"hide_scroll_group","group":"list"}]
    });
    definition["asset_order"]
        .as_array_mut()
        .unwrap()
        .push(json!("ui.button.close"));
    let mut state = View::default();
    state.call("initialize", &json!([definition])).unwrap();
    assert_eq!(
        state
            .call("toggle", &json!(["ui.toggle button.b"]))
            .unwrap(),
        true
    );
    assert_eq!(
        state
            .call("sprite", &json!(["ui.toggle button.a", null]))
            .unwrap()["key"],
        "off"
    );
    state.call("scroll", &json!(["list", 7, 8])).unwrap();
    let snapshot = state.call("snapshot", &json!([])).unwrap();
    assert_eq!(snapshot["groups"][0][1]["x"], json!(7.0));
    assert_eq!(snapshot["groups"][0][1]["y"], 0);
    let frame = state
        .call(
            "frameNodes",
            &json!([{
        "ui.button.close":{"matrix":[1,0,0,1,0,0],"states":["on push"],"ready":true},
        "ui.toggle button.b":{"matrix":[1,0,0,1,0,0],"states":["on"],"ready":false},
        "ui.toggle button.a":{"matrix":[-1,0,0,1,0,0],"states":["off"],"ready":true,"labelSizes":[[20,10]]}
    },"ui.button.close"]),
        )
        .unwrap();
    assert_eq!(frame[0]["reference"], "ui.toggle button.a");
    assert_eq!(frame[0]["node"]["matrix"][4], -7.0);
    assert_eq!(
        frame[0]["labels"][0]["matrix"],
        json!([1.0, 0.0, 0.0, 1.0, -10.0, 2.0])
    );
    assert_eq!(frame[0]["labels"][0]["clip"], frame[0]["node"]["clip"]);
    assert_eq!(frame[1]["reference"], "ui.toggle button.b");
    assert_eq!(frame[1]["interactive"], false);
    assert_eq!(frame[2]["reference"], "ui.button.close");
    assert_eq!(frame[2]["key"], "on push");
    assert_eq!(frame[2]["hitKey"], "idle");
    let first = json!({"matrix":[1,0,0,1,12.5,3],"clip":null});
    let second = json!({"matrix":[1,0,0,1,-0.25,5]});
    let parent = json!([2, 0, 0, 3, 10, 4]);
    let batch = state
        .call("scrollNodes", &json!([reference, parent, [first, second]]))
        .unwrap();
    assert_eq!(batch[0]["matrix"], json!([2.0, 0.0, 0.0, 3.0, 28.0, 13.0]));
    assert_eq!(
        batch[0]["clip"],
        json!({"x":-50.0,"y":-40.0,"width":100.0,"height":80.0})
    );
    let mut first_world = first;
    first_world["matrix"] = json!([2.0, 0.0, 0.0, 3.0, 35.0, 13.0]);
    let mut second_world = second;
    second_world["matrix"] = json!([2.0, 0.0, 0.0, 3.0, 9.5, 19.0]);
    assert_eq!(
        batch,
        json!([
            state
                .call("scrollNode", &json!([reference, first_world]))
                .unwrap(),
            state
                .call("scrollNode", &json!([reference, second_world]))
                .unwrap()
        ])
    );
    assert!(state.call("events",&json!([[{"type":"hide_scroll_group","group":"list"},{"type":"hide_scroll_group","group":"missing"}]])).is_err());
    assert_eq!(
        state.call("snapshot", &json!([])).unwrap()["overrides"],
        json!({})
    );
    assert!(state.call("buttonEvents", &json!([reference])).is_err());
    state
        .call("buttonEvents", &json!(["ui.button.close"]))
        .unwrap();
    assert_eq!(
        state.call("visibility", &json!([])).unwrap()["groupVisibility"],
        json!([["list", false]])
    );
}
#[test]
fn toggle_only_waits_for_critical_assets_that_become_visible() {
    let mut definition = scene();
    definition["assets"]["ui"]["toggle button"]["b"]["events"] = json!([
        {"type":"show","asset":{"group":"image","name":"child","layer":2,
            "critical":true,"prefetch":false,"data":{"file":"./assets/child.png","px":0,"py":0,"sx":2,"sy":0.5,"rotate":0}}}
    ]);
    definition["scroll_groups"]["list"]["members"] = json!(["ui.image.child"]);
    let mut state = View::default();
    state.call("initialize", &json!([definition])).unwrap();
    let button = json!(["ui.toggle button.b"]);
    assert_eq!(
        state.call("togglePlan", &button).unwrap(),
        json!(["ui.image.child"])
    );
    assert_eq!(
        state
            .call("togglePlan", &json!(["ui.toggle button.b", definition]))
            .unwrap(),
        json!({"required":["ui.image.child"],"declaredFiles":[
            {"path":"child.png","required":true,"bindings":["ui.image.child"]}
        ]})
    );
    assert_eq!(
        state.call("toggle", &button).unwrap(),
        json!({"ready":false,"missing":"ui.image.child"})
    );
    assert_eq!(
        state.call("togglePlan", &button).unwrap(),
        json!(["ui.image.child"])
    );
    state
        .call(
            "events",
            &json!([[{"type":"hide_scroll_group","group":"list"}]]),
        )
        .unwrap();
    assert_eq!(state.call("togglePlan", &button).unwrap(), json!([]));
    assert_eq!(state.call("toggle", &button).unwrap(), true);
    state.call("initialize", &json!([definition])).unwrap();
    assert_eq!(
        state
            .call(
                "toggle",
                &json!([
                    "ui.toggle button.b",
                    [["ui.image.child", ["./assets/child.png"]]]
                ])
            )
            .unwrap(),
        true
    );

    let mut definition = scene();
    let target = "ui.image.panel";
    definition["assets"]["ui"]["image"]["panel"] = json!({"px":0,"py":0,"sx":1,"sy":1,"rotate":0});
    definition["asset_order"]
        .as_array_mut()
        .unwrap()
        .push(json!(target));
    definition["critical"] = json!([target]);
    let event = json!({"type":"show_existing","target":target});
    definition["assets"]["ui"]["toggle button"]["b"]["events"] = json!([event]);
    state.call("initialize", &json!([definition])).unwrap();
    assert_eq!(
        state.call("visibility", &json!([])).unwrap()["visible"][0],
        json!([target, false])
    );
    // Root critical assets are prepared at Scene entry, even if initially hidden.
    assert_eq!(state.call("togglePlan", &button).unwrap(), json!([]));
    state.call("toggle", &button).unwrap();
    assert_eq!(
        state.call("visibility", &json!([])).unwrap()["visible"][0],
        json!([target, true])
    );
    for invalid in [
        json!([event, event]),
        json!([{"type":"show_existing","target":button[0]}]),
        json!([{"type":"show_existing","target":"ui.image.missing"}]),
        json!([{"type":"show_existing","target":target,"layer":0}]),
    ] {
        definition["assets"]["ui"]["toggle button"]["b"]["events"] = invalid;
        assert_eq!(
            View::validate_definition(&definition),
            Err("Invalid toggle show_existing target")
        );
    }
}

#[test]
fn scene_load_plan_keeps_prefetch_separate_from_first_display_requirements() {
    let mut definition = scene();
    let art = json!({"file":"./assets/toggle.png","uv":{"u0":0,"v0":0,"u1":1,"v1":1}});
    for name in ["a", "b"] {
        definition["assets"]["ui"]["toggle button"][name]["state"] = json!({"off":art,"on":art});
    }
    definition["assets"]["ui"]["toggle button"]["b"]["events"] = json!([
        {"type":"show","asset":{"group":"image","name":"hidden","layer":2,
            "critical":false,"prefetch":true,"data":{"file":"./assets/a-prefetch.png","px":0,"py":0,"sx":1,"sy":1,"rotate":0}}}
    ]);
    let mut state = View::default();
    state.call("initialize", &json!([definition])).unwrap();
    let a = "ui.toggle button.a";
    let b = "ui.toggle button.b";
    let hidden = "ui.image.hidden";
    let bgm = "bgm.theme";
    let se = "se.prefetched";
    definition["assets"]["bgm"]["theme"] = json!({"file":"./assets/theme.hca"});
    definition["critical"] = json!([bgm, a]);
    let bindings = View::critical_bindings(&definition).unwrap();
    assert_eq!(
        bindings[0],
        json!({"ref":bgm,"animation":false,"sources":[{"file":"./assets/theme.hca"}]})
    );
    assert_eq!(bindings[1]["ref"], a);
    assert_eq!(bindings[1]["sources"], json!([art, art]));
    let mut wire = definition.clone();
    scene_logic::document::encode_scene_asset_references(&mut wire, |_| Ok("a".repeat(64)))
        .unwrap();
    assert!(reorsg_client::ui::scene::Scene::parse(&wire.to_string(), "user/home").is_ok());
    let mut independent = definition.clone();
    let sources = json!({"left":{"file":"./assets/left.png"},"center":{"file":"./assets/center.png"},"right":{"file":"./assets/right.png"}});
    independent["assets"]["ui"]["window"]["panel"] = json!({
        "px":0,"py":0,"sx":1,"sy":1,"rotate":0,"alpha":"source","fill":"repeat",
        "slice_mode":"horizontal","slice_source_mode":"separate","slice_sources":sources,
        "size":{"width":100,"height":20}
    });
    independent["asset_order"]
        .as_array_mut()
        .unwrap()
        .push(json!("ui.window.panel"));
    independent["critical"] = json!(["ui.window.panel"]);
    let window_bindings = View::critical_bindings(&independent).unwrap();
    assert_eq!(
        window_bindings[0]["sources"],
        json!([sources["left"], sources["center"], sources["right"]])
    );
    let input = json!({"critical":[a, a], "prefetch":[b, se]});

    let normal = state
        .call("loadPlan", &json!([input, bgm, false, false]))
        .unwrap();
    assert_eq!(normal["required"], json!([a]));
    assert_eq!(normal["models"], json!([hidden, a, b]));
    assert_eq!(normal["audio"], json!([se, bgm]));

    definition["critical"] = json!([a]);
    definition["prefetch"] = json!([b]);
    let files = state
        .call("loadPlan", &json!([definition, bgm, false, false]))
        .unwrap();
    assert_eq!(
        files["declaredFiles"],
        json!([
            {"path":"toggle.png","required":true,"bindings":[a,b]},
            {"path":"a-prefetch.png","required":false,"bindings":[hidden]}
        ])
    );
    assert_eq!(files["loadOrder"], json!([a, bgm, b, hidden]));
    let mut wrong_scene = definition.clone();
    wrong_scene["scene"] = json!("another_scene");
    assert_eq!(
        state.call("loadPlan", &json!([wrong_scene, bgm, false, false])),
        Err("Invalid Scene document")
    );

    let validation = state
        .call("loadPlan", &json!([input, bgm, true, false]))
        .unwrap();
    assert_eq!(validation["required"], json!([a]));
    assert_eq!(validation["models"], json!([a]));
    assert_eq!(validation["audio"], json!([]));

    let preview = state
        .call("loadPlan", &json!([input, bgm, false, true]))
        .unwrap();
    assert_eq!(preview["required"], json!([a, b, bgm]));
    assert_eq!(preview["models"], json!([a, b]));
    assert_eq!(preview["groupVisibility"], json!([["list", true]]));
    assert_eq!(preview["audio"], json!([bgm]));

    for (require_visible, ready, missing) in [
        (false, vec![b, se], Some(a)),
        (false, vec![a], None),
        (true, vec![a, bgm], Some(b)),
        (true, vec![a, b], Some(bgm)),
        (true, vec![a, b, bgm], None),
    ] {
        let ready: Vec<_> = ready
            .into_iter()
            .map(|reference| (reference, ["./assets/shared.png"]))
            .collect();
        let readiness = state
            .call(
                "loadPlan",
                &json!([input, bgm, false, require_visible, ready]),
            )
            .unwrap();
        assert_eq!(
            readiness,
            json!({"ready":missing.is_none(),"missing":missing})
        );
    }
    let dependencies = ["./assets/ui/sheet.plist", "./assets/ui/texture.png"];
    for (completed, prepared, expected) in [
        (&dependencies[..1], false, false),
        (&dependencies[..], false, false),
        (&dependencies[..1], true, false),
        (&dependencies[..], true, true),
    ] {
        let report = json!([[a, dependencies, completed, prepared]]);
        let readiness = state
            .call("loadPlan", &json!([input, bgm, false, false, report]))
            .unwrap();
        let mut result = json!({"ready":expected,"missing":(!expected).then_some(a)});
        if completed.len() < dependencies.len() {
            result["missingPath"] = json!(dependencies[completed.len()]);
        }
        assert_eq!(readiness, result);
    }
}

#[test]
fn attached_effects_inherit_scene_and_toggle_binding_priorities() {
    let mut definition = scene();
    let art = json!({"file":"./assets/toggle.png","uv":{"u0":0,"v0":0,"u1":1,"v1":1}});
    for (name, effect) in [("a", "tap"), ("b", "optional")] {
        definition["assets"]["ui"]["toggle button"][name]["state"] = json!({"off":art,"on":art});
        definition["assets"]["ui"]["toggle button"][name]["se"] = json!(effect);
    }
    for name in ["tap", "optional", "hidden"] {
        definition["assets"]["se"][name] = json!({"file":format!("./assets/{name}.hca")});
    }
    let mut background = definition.clone();
    background["assets"]["background"]["main"] = json!({"file":"./assets/background.png", "button":{"se":"tap","transition":{"mode":"normal","scene":"user/home"}}});
    background["critical"] = json!(["background.main"]);
    let mut background_view = View::default();
    background_view
        .call("initialize", &json!([background]))
        .unwrap();
    assert_eq!(
        background_view
            .call("effectReference", &json!(["background.main"]))
            .unwrap(),
        "se.tap"
    );
    let frame = background_view.call("frameNodes", &json!([{"background.main":{"matrix":[1,0,0,1,0,0],"states":["normal"],"ready":true}}, null])).unwrap();
    assert_eq!(frame[0]["interactive"], true);
    background["assets"]["background"]["main"]["button"]["se"] = json!("unknown");
    assert!(View::validate_definition(&background).is_err());
    definition["critical"] = json!(["ui.toggle button.a"]);
    definition["prefetch"] = json!(["ui.toggle button.b"]);
    definition["assets"]["ui"]["toggle button"]["b"]["events"] = json!([
        {"type":"show","asset":{"group":"button","name":"child","layer":2,"critical":true,"prefetch":false,
            "data":{"px":0,"py":0,"sx":1,"sy":1,"rotate":0,"se":"hidden","state":{"idle":art,"on push":art}}}}
    ]);
    let mut state = View::default();
    state.call("initialize", &json!([definition])).unwrap();
    let plan = state
        .call("loadPlan", &json!([definition, null, false, false]))
        .unwrap();
    assert_eq!(plan["required"], json!(["ui.toggle button.a", "se.tap"]));
    assert_eq!(plan["audio"], json!(["se.tap", "se.optional"]));
    let bindings = View::critical_bindings(&definition).unwrap();
    assert_eq!(bindings[1]["ref"], "se.tap");
    assert_eq!(bindings[1]["sources"], json!([{"file":"./assets/tap.hca"}]));
    let toggle = "ui.toggle button.b";
    assert_eq!(
        state.call("togglePlan", &json!([toggle])).unwrap(),
        json!(["se.hidden", "ui.button.child"])
    );
    assert_eq!(
        state
            .call("toggle", &json!([toggle, [["ui.button.child", []]]]))
            .unwrap()["missing"],
        "se.hidden"
    );
    assert_eq!(
        state
            .call(
                "toggle",
                &json!([
                    toggle,
                    [
                        ["ui.button.child", []],
                        ["se.hidden", ["./assets/hidden.hca"]]
                    ]
                ])
            )
            .unwrap(),
        true
    );
}

#[test]
fn animation_clock_starts_at_first_visible_evaluation() {
    let mut state = View::default();
    state.call("initialize", &json!([scene()])).unwrap();
    assert_eq!(
        state
            .call("animationTime", &json!(["animation.test", 1000]))
            .unwrap(),
        json!({"first":true,"seconds":0.0})
    );
    assert_eq!(
        state
            .call("animationTime", &json!(["animation.test", 1250]))
            .unwrap(),
        json!({"first":false,"seconds":0.25})
    );
}
