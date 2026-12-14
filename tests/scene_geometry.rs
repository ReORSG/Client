use reorsg_client::presentation::scene_geometry::dispatch;
use serde_json::json;

#[test]
fn background_fills_the_scene_basis_across_texture_sizes() {
    let geometry = |width, height| {
        dispatch(
            "backgroundGeometry",
            &json!([{"width":width,"height":height}]),
        )
        .unwrap()
    };
    let baseline = geometry(1920, 1080);
    assert_eq!(geometry(1024, 576), baseline);
    assert_eq!(geometry(2560, 1440), baseline);
    assert_eq!(baseline["width"], 1920.0);
    assert_eq!(baseline["height"], 1080.0);
    let cropped = geometry(1024, 768);
    assert_eq!(cropped["patches"][0]["v0"], 0.125);
    assert_eq!(cropped["patches"][0]["v1"], 0.875);
}

#[test]
fn affine_projection_round_trips_and_singular_matrix_is_not_inverted() {
    let matrix = dispatch(
        "transform",
        &json!([{"px":13,"py":-7,"sx":2,"sy":3,
          "rotate":std::f64::consts::FRAC_PI_2,"flip_x":true}]),
    )
    .unwrap();
    let projected = dispatch("point", &json!([matrix, 5, 9])).unwrap();
    // F(5,9)=(-5,9), S=(-10,27), R=(-27,-10), T=(-14,-17).
    assert!((projected["x"].as_f64().unwrap() + 14.0).abs() < 1e-9);
    assert!((projected["y"].as_f64().unwrap() + 17.0).abs() < 1e-9);
    let local = dispatch("inversePoint", &json!([matrix, -14, -17])).unwrap();
    assert!((local["x"].as_f64().unwrap() - 5.0).abs() < 1e-9);
    assert!((local["y"].as_f64().unwrap() - 9.0).abs() < 1e-9);
    assert_eq!(
        dispatch("inversePoint", &json!([[1, 2, 2, 4, 0, 0], 3, 20])).unwrap(),
        json!(null)
    );
}

#[test]
fn viewport_and_nine_slice_keep_authored_geometry() {
    let viewport = dispatch("viewport", &json!([720, 1280, {"top":30,"bottom":10}])).unwrap();
    assert_eq!(viewport["top"], json!(447.5));
    assert_eq!(viewport["cy"], json!(650.0));
    assert_eq!(viewport["height"], json!(405.0));
    for (width, height, left, top, game_width, game_height) in [
        (1280, 720, 0.0, 0.0, 1280.0, 720.0),
        (1024, 768, 0.0, 96.0, 1024.0, 576.0),
        (1920, 1200, 0.0, 60.0, 1920.0, 1080.0),
        (2520, 1080, 300.0, 0.0, 1920.0, 1080.0),
        (400, 800, 0.0, 287.5, 400.0, 225.0),
    ] {
        let view = dispatch("viewport", &json!([width, height, {}])).unwrap();
        assert_eq!(view["left"], left);
        assert_eq!(view["top"], top);
        assert_eq!(view["width"], game_width);
        assert_eq!(view["height"], game_height);
        assert_eq!(
            reorsg_client::presentation::render::dispatch(
                "viewportHit",
                &json!([view, {"left":0,"top":0}, left+1.0, top+1.0])
            )
            .unwrap(),
            true
        );
        if left > 0.0 || top > 0.0 {
            assert_eq!(
                reorsg_client::presentation::render::dispatch(
                    "viewportHit",
                    &json!([view, {"left":0,"top":0}, 0.0, 0.0])
                )
                .unwrap(),
                false
            );
        }
    }
    let geometry = dispatch("windowGeometry", &json!([
        {"width":100,"height":80},
        {"size":{"width":200,"height":160},"slice":{"left":10,"right":10,"top":20,"bottom":20},"fill":"repeat","alpha":"source"}
    ])).unwrap();
    assert_eq!(geometry["patches"].as_array().unwrap().len(), 9);
    assert_eq!(geometry["patches"][4]["repeatX"], json!(2.25));
    assert_eq!(geometry["patches"][4]["repeatY"], json!(3.0));
    assert_eq!(geometry["patches"][4]["u0"], json!(0.1));
    assert!(
        dispatch(
            "imageGeometry",
            &json!([{"width":100,"height":80},{"uv":{"u0":0.5,"v0":0,"u1":0.5,"v1":1}}])
        )
        .is_err()
    );
}

#[test]
fn scaled_window_reflows_patches_and_uses_the_same_extent_for_hit_testing() {
    use reorsg_client::presentation::render;
    let data = json!({"px":0,"py":0,"sx":2,"sy":0.5,"rotate":0,
        "size":{"width":200,"height":160},"slice":{"left":10,"right":10,"top":20,"bottom":20},
        "fill":"stretch","alpha":"source"});
    let geometry = dispatch("windowGeometry", &json!([{"width":100,"height":80},data])).unwrap();
    let matrix = dispatch("windowTransform", &json!([data])).unwrap();
    assert_eq!(matrix, json!([1.0, 0.0, -0.0, 1.0, 0.0, 0.0]));
    assert_eq!(geometry["width"], 400.0);
    assert_eq!(geometry["height"], 80.0);
    assert_eq!(geometry["patches"][0]["width"], 10.0);
    assert_eq!(geometry["patches"][0]["height"], 20.0);
    let mut shrunk = data.clone();
    shrunk["size"]["width"] = json!(100);
    shrunk["slice"]["left"] = json!(24);
    shrunk["slice"]["right"] = json!(24);
    shrunk["sx"] = json!(0.49);
    let image = json!({"width":100,"height":80});
    let boundary = dispatch("windowGeometry", &json!([image, shrunk])).unwrap();
    assert_eq!(boundary["patches"][1]["width"], 1.0);
    for invalid in [0.48, 0.485] {
        shrunk["sx"] = json!(invalid);
        assert!(dispatch("windowGeometry", &json!([image, shrunk])).is_err());
    }
    let node = json!({"matrix":matrix,"geometry":geometry});
    let view = dispatch("viewport", &json!([1280, 720, {}])).unwrap();
    let origin = json!({"left":0,"top":0});
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 773, 386])).unwrap(),
        true
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 774, 386])).unwrap(),
        false
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 773, 387])).unwrap(),
        false
    );
}

#[test]
fn scaled_sprite_draw_and_hit_share_the_safe_area_projection() {
    use reorsg_client::presentation::render;

    let matrix = dispatch(
        "transform",
        &json!([{"px":150,"py":30,"sx":2,"sy":0.5,"rotate":0}]),
    )
    .unwrap();
    let geometry = dispatch("imageGeometry", &json!([{"width":100,"height":80},{}])).unwrap();
    let node = json!({"matrix":matrix,"geometry":geometry});
    let view = dispatch(
        "viewport",
        &json!([1640,740,{"left":20,"right":20,"bottom":20}]),
    )
    .unwrap();
    assert_eq!(view["left"], 180.0);
    assert_eq!(view["width"], 1280.0);
    let plan = render::dispatch(
        "draw",
        &json!([node, view, {"width":1640,"height":740},{"width":3280,"height":1480}]),
    )
    .unwrap();
    assert_eq!(plan["scissor"], json!([360.0, 40.0, 2560.0, 1440.0]));
    let vertices = &plan["patches"][0]["vertices"];
    let css_x = |i: usize| (vertices[i].as_f64().unwrap() + 1.0) * 820.0;
    assert!((css_x(8) - css_x(0) - 200.0 * 2.0 / 3.0).abs() < 1e-9);
    let origin = json!({"left":10,"top":20});
    for (x, y, expected) in [(995, 360, true), (998, 360, false), (930, 374, false)] {
        assert_eq!(
            render::dispatch("hit", &json!([node, view, origin, x, y])).unwrap(),
            expected
        );
    }
}
