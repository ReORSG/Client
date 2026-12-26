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
    assert_eq!(baseline["width"], 1280.0);
    assert_eq!(baseline["height"], 720.0);
    let cropped = geometry(1024, 768);
    assert_eq!(cropped["patches"][0]["v0"], 0.125);
    assert_eq!(cropped["patches"][0]["v1"], 0.875);
    let raster = dispatch("textRaster", &json!([[-10.2, -5.2, 10.3, 5.1], 0])).unwrap();
    assert_eq!(raster["size"], json!([22, 12]));
    assert_eq!(raster["drawOrigin"], json!([11.0, 6.0]));
    assert_eq!(raster["pixels"], 264);
    assert!(dispatch("textRaster", &json!([[0, 0, 9000, 2], 0])).is_err());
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
    let caps = json!([
        {"width":32,"height":8,"uv":{"u0":0.0,"v0":0.0,"u1":0.15625,"v1":1.0}},
        {"width":4,"height":8},
        {"width":7,"height":8}
    ]);
    let button = dispatch("buttonGeometry", &json!([caps,21,{"mode":"separate"}])).unwrap();
    assert_eq!(button["width"], 21);
    assert_eq!(button["layers"][0][1]["width"], 5);
    assert_eq!(button["layers"][1][1]["repeatX"], 2.25);
    assert_eq!(button["layers"][2][1]["x"], 14);
    let mirrored = dispatch("buttonGeometry", &json!([caps, 21, null])).unwrap();
    assert_eq!(mirrored["layers"][2][1]["u0"], 0.15625);
    assert_eq!(mirrored["layers"][2][1]["u1"], 0.0);
    assert!(dispatch("buttonGeometry", &json!([caps,12,{"mode":"separate"}])).is_err());
    assert!(
        dispatch(
            "imageGeometry",
            &json!([{"width":100,"height":80},{"uv":{"u0":0.5,"v0":0,"u1":0.5,"v1":1}}])
        )
        .is_err()
    );
}

#[test]
fn normal_images_restore_pixel_edges_before_drawing() {
    let image = json!({"width":10,"height":8});
    let data = json!({"uv":{"u0":0.25,"v0":0.1875,"u1":0.85,"v1":0.8125}});
    let geometry = dispatch("imageGeometry", &json!([image, data])).unwrap();
    assert_eq!(geometry["width"], 6.0);
    assert_eq!(geometry["height"], 4.0);
    assert_eq!(geometry["patches"][0]["u0"], 0.2);
    assert_eq!(geometry["patches"][0]["v0"], 0.25);
    assert_eq!(geometry["patches"][0]["u1"], 0.8);
    assert_eq!(geometry["patches"][0]["v1"], 0.75);
    let gauge = dispatch("loadingGauge", &json!([geometry, 0.5])).unwrap();
    assert_eq!(gauge["width"], 6.0);
    assert_eq!(gauge["patches"][0]["width"], 3.0);
    assert_eq!(gauge["patches"][0]["height"], 4.0);
    assert_eq!(gauge["patches"][0]["u0"], 0.2);
    assert_eq!(gauge["patches"][0]["u1"], 0.5);
    let empty = json!({"uv":{"u0":0.01,"v0":0.01,"u1":0.02,"v1":0.02}});
    assert!(dispatch("imageGeometry", &json!([image, empty])).is_err());
}

#[test]
fn window_crop_preserves_uv_just_below_a_pixel_half_tie() {
    let input = scene_logic::json::parse_value(
        r#"[{"width":100,"height":5},
        {"file":"./assets/window/panel.png","alpha":"source","fill":"stretch",
         "px":0,"py":0,"rotate":0,"sx":1,"sy":1,"slice_mode":"horizontal",
         "size":{"width":200,"height":5},"slice":{"left":1,"right":1,"top":0,"bottom":0},
         "uv":{"u0":0.19499999999999998,"v0":0,"u1":0.85,"v1":1}}]"#,
    )
    .unwrap();
    let geometry = dispatch("windowGeometry", &input).unwrap();
    assert_eq!(geometry["patches"][0]["u0"], 0.19);
}

#[test]
fn scaled_window_reflows_patches_and_uses_the_same_extent_for_hit_testing() {
    use reorsg_client::presentation::render;
    let data = json!({"px":0,"py":0,"sx":2,"sy":0.5,"rotate":0,
        "size":{"width":200,"height":160},"slice":{"left":10,"right":10,"top":20,"bottom":20},
        "fill":"stretch","alpha":"source"});
    let geometry = dispatch("windowGeometry", &json!([{"width":100,"height":80},data])).unwrap();
    let mut scene_window = data.clone();
    scene_window["file"] = json!("./assets/window/panel.png");
    assert_eq!(
        dispatch(
            "windowGeometry",
            &json!([{"width":100,"height":80},scene_window])
        )
        .unwrap(),
        geometry
    );
    scene_window["file"] = json!("./assets/window/panel.hca");
    assert!(
        dispatch(
            "windowGeometry",
            &json!([{"width":100,"height":80},scene_window])
        )
        .is_err()
    );
    let matrix = dispatch("windowTransform", &json!([data])).unwrap();
    assert_eq!(matrix, json!([1.0, 0.0, -0.0, 1.0, 0.0, 0.0]));
    let mut reflected = data.clone();
    reflected["flip_x"] = json!(true);
    reflected["px"] = json!(7);
    assert_eq!(
        dispatch("windowTransform", &json!([reflected])).unwrap(),
        json!([-1.0, -0.0, -0.0, 1.0, 7.0, 0.0])
    );
    reflected["flip_x"] = json!(1);
    assert!(dispatch("windowTransform", &json!([reflected])).is_err());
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
    shrunk["sx"] = json!(0.505);
    assert_eq!(
        dispatch("windowGeometry", &json!([image, shrunk])).unwrap()["width"],
        50.0
    );
    for invalid in [0.48, 0.485] {
        shrunk["sx"] = json!(invalid);
        assert!(dispatch("windowGeometry", &json!([image, shrunk])).is_err());
    }
    let mut sliced = data.clone();
    sliced["uv"] = json!({"u0":0.1,"v0":0.25,"u1":0.6,"v1":0.75});
    sliced["fill"] = json!("repeat");
    for (mode, edges, tile_axis, stretch_axis, ratio) in [
        (
            "horizontal",
            json!({"left":10,"right":10,"top":0,"bottom":0}),
            "repeatX",
            "repeatY",
            380.0 / 30.0,
        ),
        (
            "vertical",
            json!({"left":0,"right":0,"top":10,"bottom":10}),
            "repeatY",
            "repeatX",
            60.0 / 20.0,
        ),
    ] {
        sliced["slice_mode"] = json!(mode);
        sliced["slice"] = edges;
        let geometry = dispatch("windowGeometry", &json!([image, sliced])).unwrap();
        let patches = geometry["patches"].as_array().unwrap();
        assert_eq!(patches.len(), 3);
        assert_eq!(patches[0]["u0"], 0.1);
        assert_eq!(patches[0]["v0"], 0.25);
        assert_eq!(patches[1][tile_axis], ratio);
        assert_eq!(patches[1][stretch_axis], 1.0);
        let mut override_data = sliced.clone();
        let center_uv = override_data.as_object_mut().unwrap().remove("uv").unwrap();
        override_data.as_object_mut().unwrap().remove("slice");
        override_data["slice_source_mode"] = json!("separate");
        let keys = if mode == "horizontal" {
            ["left", "right"]
        } else {
            ["top", "bottom"]
        };
        override_data["slice_sources"] = json!({(keys[0]):{"file":"./assets/ui/other.png"},"center":{"file":"./assets/window/panel.png","uv":center_uv},(keys[1]):{"file":"./assets/ui/edge.png"}});
        let sources = dispatch("imageStateSources", &json!(["window", override_data])).unwrap();
        assert_eq!(sources[0][1][2], json!({"file":"./assets/ui/edge.png"}));
        let replacement = json!({"width":6,"height":13});
        let oversized = json!({"width":400,"height":400});
        assert!(
            dispatch(
                "windowLayers",
                &json!([[oversized, image, replacement], override_data])
            )
            .is_err()
        );
        let result = dispatch(
            "windowLayers",
            &json!([[replacement, image, replacement], override_data]),
        )
        .unwrap();
        assert_eq!(result["layers"][0][0], 0);
        assert_eq!(result["layers"][0][1]["tiled"], false);
        let separate_ratio = if mode == "horizontal" {
            388.0 / 50.0
        } else {
            54.0 / 40.0
        };
        assert_eq!(result["layers"][1][1][tile_axis], separate_ratio);
        assert_eq!(result["layers"][1][1]["tiled"], true);
        let edge = &result["layers"][2];
        assert_eq!(edge[0], 2);
        assert_eq!(edge[1]["tiled"], false);
        assert_eq!(edge[1]["u0"], 0.0);
        assert_eq!(edge[1]["v0"], 0.0);
        assert_eq!(edge[1]["u1"], 1.0);
        assert_eq!(edge[1]["v1"], 1.0);
        override_data["fill"] = json!("stretch");
        let result = dispatch(
            "windowLayers",
            &json!([[replacement, image, replacement], override_data]),
        )
        .unwrap();
        assert_eq!(result["layers"][0][0], 0);
        assert_eq!(result["layers"][1][0], 1);
        assert_eq!(result["layers"][2][0], 2);
        assert_eq!(result["layers"][1][1][tile_axis], 1.0);
        assert_eq!(result["layers"][1][1]["tiled"], false);
    }
    sliced["slice_mode"] = json!("horizontal");
    assert!(dispatch("windowGeometry", &json!([image, sliced])).is_err());
    let node = json!({"matrix":matrix,"geometry":geometry});
    let view = dispatch("viewport", &json!([1280, 720, {}])).unwrap();
    let origin = json!({"left":0,"top":0});
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 840, 400])).unwrap(),
        true
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 841, 400])).unwrap(),
        false
    );
    assert_eq!(
        render::dispatch("hit", &json!([node, view, origin, 840, 401])).unwrap(),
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
    assert!((css_x(8) - css_x(0) - 200.0).abs() < 1e-9);
    let origin = json!({"left":10,"top":20});
    for (x, y, expected) in [(1080, 360, true), (1081, 360, false), (930, 371, false)] {
        assert_eq!(
            render::dispatch("hit", &json!([node, view, origin, x, y])).unwrap(),
            expected
        );
    }
}
