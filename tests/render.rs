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
fn wheel_requires_one_visible_group_inside_the_game_viewport() {
    let group = json!({"px":0,"py":0,"width":100,"height":100,"x":3,"y":4});
    let input = json!([view(),{"left":0,"top":0},640,360,10,20,[["a",group]],{"a":true}]);
    assert_eq!(
        dispatch("wheel", &input).unwrap(),
        json!({"name":"a","x":13.0,"y":24.0})
    );
    let mut ambiguous = input;
    ambiguous[6] = json!([["a", group], ["b", group]]);
    ambiguous[7]["b"] = json!(true);
    assert!(dispatch("wheel", &ambiguous).unwrap().is_null());
    let portrait = reorsg_client::presentation::scene_geometry::dispatch(
        "viewport",
        &json!([400, 900, {"top":20,"bottom":30}]),
    )
    .unwrap();
    let tall_group = json!({"px":0,"py":0,"width":1000,"height":4320,"x":0,"y":0});
    let mut scroll =
        json!([portrait,{"left":5,"top":10},205,100,10,20,[["a",tall_group]],{"a":true}]);
    assert!(dispatch("wheel", &scroll).unwrap().is_null());
    scroll[3] = json!(455);
    assert_eq!(dispatch("wheel", &scroll).unwrap()["name"], "a");
}
