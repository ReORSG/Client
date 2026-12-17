use reorsg_client::presentation::render::dispatch;
use serde_json::json;

fn view() -> serde_json::Value {
    json!({"scale":1,"cx":640,"cy":360,"left":0,"top":0,"width":1280,"height":720})
}
#[test]
fn renderer_emits_two_triangles_and_inverts_hit_coordinates() {
    let node = json!({"matrix":[2,0,0,0.5,0,0],"geometry":{"width":100,"height":80,"patches":[{"x":0,"y":0,"width":100,"height":80,"u0":0,"v0":0,"u1":1,"v1":1}]}});
    let plan = dispatch(
        "draw",
        &json!([node,view(),{"width":1280,"height":720},{"width":2560,"height":1440}]),
    )
    .unwrap();
    assert_eq!(plan["scissor"], json!([0.0, 0.0, 2560.0, 1440.0]));
    assert_eq!(plan["tint"], json!([1.0, 1.0, 1.0, 1.0]));
    assert_eq!(plan["blend"], json!([770, 771]));
    let clip = json!({"scale":1,"cx":50,"cy":25,"left":0.6,"top":0.6,"width":19.6,"height":49.8});
    let fractional = dispatch(
        "draw",
        &json!([node,clip,{"width":100.4,"height":50.4},{"width":100,"height":50}]),
    )
    .unwrap();
    assert_eq!(fractional["scissor"], json!([1.0, 0.0, 19.0, 49.0]));
    assert!(
        dispatch(
            "draw",
            &json!([node,clip,{"width":100.4,"height":50.4},{"width":0,"height":50}]),
        )
        .unwrap()
        .is_null()
    );
    let vertices = plan["patches"][0]["vertices"].as_array().unwrap();
    assert_eq!(vertices.len(), 24);
    assert_eq!(vertices[0], json!(-0.15625));
    assert_eq!(
        dispatch("hit", &json!([node,view(),{"left":10,"top":20},750,399])).unwrap(),
        json!(true)
    );
    assert_eq!(
        dispatch("hit", &json!([node,view(),{"left":10,"top":20},750,401])).unwrap(),
        json!(false)
    );
    let empty_node = json!({"matrix":[1,0,0,1,0,0],"geometry":{"width":0,"height":80}});
    assert_eq!(
        dispatch(
            "hit",
            &json!([empty_node,view(),{"left":0,"top":0},640,360])
        )
        .unwrap(),
        json!(false)
    );
}
#[test]
fn renderer_keeps_flipped_texture_uvs_and_tile_coordinates() {
    let patch = json!({"x":0,"y":0,"width":100,"height":80,"u0":0.75,"v0":0.25,"u1":0.25,"v1":1.0});
    let mut tiled = patch.clone();
    tiled["tiled"] = json!(true);
    tiled["repeatX"] = json!(2.5);
    tiled["repeatY"] = json!(1.5);
    let node = json!({"matrix":[1,0,0,1,0,0],"tint":[1,0.5,0.25,0],"blend":[776,0],"geometry":{"width":100,"height":80,"patches":[patch,tiled]}});
    let plan = dispatch(
        "draw",
        &json!([node,view(),{"width":1280,"height":720},{"width":1280,"height":720}]),
    )
    .unwrap();
    let [flipped, tiled] = plan["patches"].as_array().unwrap().as_slice() else {
        panic!("expected two projected patches");
    };
    assert_eq!(flipped["vertices"][2], 0.75);
    assert_eq!(flipped["vertices"][10], 0.25);
    assert_eq!(tiled["uv"], json!([0.75, 0.25, 0.25, 1.0]));
    assert_eq!(tiled["vertices"][2], 0.0);
    assert_eq!(tiled["vertices"][7], 1.5);
    assert_eq!(tiled["vertices"][10], 2.5);
    assert_eq!(plan["tint"], json!([1.0, 0.5, 0.25, 0.0]));
    assert_eq!(plan["blend"], json!([776, 0]));
    let mut invalid = node;
    invalid["blend"] = json!([770, 776]);
    assert!(
        dispatch(
            "draw",
            &json!([invalid,view(),{"width":1280,"height":720},{"width":1280,"height":720}])
        )
        .is_err()
    );
}

#[test]
fn title_background_hit_excludes_the_canvas_margins() {
    let viewport = reorsg_client::presentation::scene_geometry::dispatch(
        "viewport",
        &json!([400, 900, {"top":20,"bottom":30}]),
    )
    .unwrap();
    let origin = json!({"left":5,"top":10});
    assert_eq!(
        dispatch("viewportHit", &json!([viewport, origin, 205, 455])).unwrap(),
        true
    );
    assert_eq!(
        dispatch("viewportHit", &json!([viewport, origin, 205, 100])).unwrap(),
        false
    );
}
#[test]
fn wheel_selects_last_visible_group_and_clamps_to_content() {
    let group =
        json!({"px":0,"py":0,"width":100,"height":100,"x":0,"y":0,"scroll_x":true,"scroll_y":true});
    let input = json!([view(),{"left":0,"top":0},640,360,0,120,[["a",group]],{"a":true},0,false,
        [["a",[1,0,0,1,0,0],[200,140]]]]);
    assert_eq!(
        dispatch("wheel", &input).unwrap(),
        json!({"name":"a","x":0.0,"y":-20.0})
    );
    let mut ambiguous = input;
    ambiguous[6] = json!([["a", group], ["b", group]]);
    ambiguous[7]["b"] = json!(true);
    assert_eq!(
        dispatch("wheel", &ambiguous).unwrap(),
        json!({"name":"b","x":0.0,"y":0.0})
    );
    let portrait = reorsg_client::presentation::scene_geometry::dispatch(
        "viewport",
        &json!([400, 900, {"top":20,"bottom":30}]),
    )
    .unwrap();
    let tall_group = json!({"px":0,"py":0,"width":1000,"height":4320,"x":0,"y":0,"scroll_y":true});
    let mut scroll = json!([portrait,{"left":5,"top":10},205,100,10,20,[["a",tall_group]],{"a":true},0,false,[]]);
    assert!(dispatch("wheel", &scroll).unwrap().is_null());
    scroll[3] = json!(455);
    assert_eq!(dispatch("wheel", &scroll).unwrap()["name"], "a");
}
