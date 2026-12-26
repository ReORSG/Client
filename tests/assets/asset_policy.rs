use reorsg_client::assets::browser_policy::{dictionary, local_path, manifest, resolve};
use serde_json::json;

#[test]
fn fixed_build_placement_accepts_pinned_masters_but_rejects_local_data() {
    use reorsg_client::assets::browser_policy::dispatch;
    let input = |path| {
        json!({"version":"a".repeat(64), "files":[
            {"path":path, "size_bytes":12, "sha256":"b".repeat(64)}
        ]})
    };
    let master = input("assets/data/character/character_master.csv");
    assert_eq!(
        manifest(&master).unwrap()["invalid_path"],
        master["files"][0]["path"]
    );
    assert!(
        dispatch("fixedBuildPlacement", &json!([master.to_string()])).unwrap()["files"].is_array()
    );
    for local in [
        "assets/dict/hca/assets_dict.json",
        "assets/.versions/1/asset.png",
        "log/error.log",
    ] {
        assert_eq!(
            dispatch("fixedBuildPlacement", &json!([input(local).to_string()])).unwrap()["invalid_path"],
            local
        );
    }
}

#[test]
fn scene_dictionary_paths_include_registered_references_and_exclude_non_asset_values() {
    use reorsg_client::assets::browser_policy::dispatch;
    use scene_logic::index::SceneIndexDocument;
    use sha2::{Digest, Sha256};
    let index = SceneIndexDocument::from_paths(
        [
            "./assets/scene/title.json",
            "./assets/scene/offline_loading.json",
            "./assets/scene/online_only.json",
        ],
        |bytes| Sha256::digest(bytes).into(),
    )
    .unwrap();
    let mut index = serde_json::to_value(index).unwrap();
    let mut manifest_paths = vec![
        "assets/scene/title.json",
        "assets/scene/offline_loading.json",
        "assets/scene/online_only.json",
        "assets/scene/scene_index.json",
        "runtime_config.json",
    ];
    let names = dispatch(
        "initialSceneNames",
        &json!([index.to_string(), manifest_paths]),
    )
    .unwrap();
    for name in ["title", "offline_loading", "online_only"] {
        assert!(names.as_array().unwrap().contains(&json!(name)));
    }
    manifest_paths.push("assets/scene/unindexed.json");
    assert!(
        dispatch(
            "initialSceneNames",
            &json!([index.to_string(), manifest_paths])
        )
        .is_err()
    );
    manifest_paths.pop();
    assert!(
        dispatch(
            "initialSceneNames",
            &json!([index.to_string(), &manifest_paths[1..]])
        )
        .is_err()
    );
    index["scenes"][0]["scene_id"] = json!(0);
    assert!(
        dispatch(
            "initialSceneNames",
            &json!([index.to_string(), manifest_paths])
        )
        .is_err()
    );
    let title_art = json!({"file":"./assets/ui/title.png","uv":{"u0":0,"v0":0,"u1":1,"v1":1}});
    let brand = json!({"type":"plist_sprite","plist":"./assets/ui/brand.plist",
        "sprite":"unused.png"});
    let scene = json!({
        "version":2, "scene":"title",
        "assets":{
            "bgm":{"theme":{"file":"./assets/audio/theme.hca"}}, "se":{},
            "background":{"main":{"file":"./assets/ui/title.png"}},
            "ui":{"image":{"brand":{"source":brand}},
                "button":{}, "toggle button":{"toggle":{"default":"off",
                    "state":{"off":title_art,"on":title_art},"events":[{
                    "type":"show","asset":{"group":"image","name":"nested","layer":3,
                        "critical":false,"prefetch":false,"data":{"file":"./assets/ui/nested.png"}}
                }]}}, "window":{}},
            "animation":{"spark":{"file":"./assets/effects/spark.ExportJson","key":"idle",
                "embedded_textures":[{"plist":"./assets/effects/spark.plist"}]}}
        },
        "asset_order":["animation.spark","ui.image.brand","ui.toggle button.toggle"], "critical":[], "prefetch":[]
    });
    let refs = dispatch(
        "resolvedSceneResourceReferences",
        &json!([scene.to_string(), "title"]),
    )
    .unwrap();
    assert!(dispatch("sceneFileReferences", &json!([scene.to_string(), "title"])).is_err());
    let mut wire = scene.clone();
    scene_logic::document::encode_scene_asset_references(&mut wire, |_| Ok("a".repeat(64)))
        .unwrap();
    let identities = dispatch("sceneFileReferences", &json!([wire.to_string(), "title"])).unwrap();
    assert_eq!(identities.as_array().unwrap().len(), 6);
    assert!(refs["unresolved_se"].is_null());
    let mut independent = scene.clone();
    independent["assets"]["ui"]["window"]["panel"] = json!({
        "px":0,"py":0,"sx":1,"sy":1,"rotate":0,"alpha":"source","fill":"repeat",
        "slice_mode":"vertical","slice_source_mode":"separate",
        "slice_sources":{"top":{"file":"./assets/ui/top.png"},"center":{"file":"./assets/ui/center.jpg"},"bottom":{"file":"./assets/ui/bottom.png"}},
        "size":{"width":30,"height":100}
    });
    independent["asset_order"]
        .as_array_mut()
        .unwrap()
        .push(json!("ui.window.panel"));
    let independent_refs = dispatch(
        "resolvedSceneResourceReferences",
        &json!([independent.to_string(), "title"]),
    )
    .unwrap();
    for path in [
        "./assets/ui/top.png",
        "./assets/ui/center.jpg",
        "./assets/ui/bottom.png",
    ] {
        assert!(
            independent_refs["files"]
                .as_array()
                .unwrap()
                .contains(&json!(path))
        );
    }
    let mut overlay_root = wire.clone();
    overlay_root["overlays"] = json!(["hud"]);
    let mut overlay = wire;
    overlay["scene"] = json!("hud");
    let catalogue = |child: &serde_json::Value| json!({"title":overlay_root.to_string(),"hud":child.to_string()});
    assert!(
        dispatch("initialSceneOverlayGraph", &json!([catalogue(&overlay)]))
            .unwrap()
            .is_null()
    );
    overlay["overlays"] = json!(["title"]);
    assert_eq!(
        dispatch("initialSceneOverlayGraph", &json!([catalogue(&overlay)])).unwrap()["path"],
        json!(["hud", "title", "hud"])
    );
    assert!(
        dispatch(
            "initialSceneOverlayGraph",
            &json!([{"title":overlay_root.to_string()}])
        )
        .unwrap()["error"]
            .is_string()
    );
    let mut audio = scene.clone();
    audio["assets"]["animation"]["spark"]["se"] = json!("spark_effect");
    let audio_refs = |scene: &serde_json::Value| {
        dispatch(
            "resolvedSceneResourceReferences",
            &json!([scene.to_string(), "title"]),
        )
        .unwrap()
    };
    assert_eq!(audio_refs(&audio)["unresolved_se"], "spark_effect");
    audio["assets"]["se"]["spark_effect"] = json!({"file":"./assets/audio/spark.hca"});
    let audio_refs = audio_refs(&audio);
    assert!(audio_refs["unresolved_se"].is_null());
    assert!(
        audio_refs["files"]
            .as_array()
            .unwrap()
            .contains(&json!("./assets/audio/spark.hca"))
    );
    assert_eq!(
        refs["animations"],
        json!([scene["assets"]["animation"]["spark"]])
    );
    assert_eq!(refs["atlases"], json!([brand]));
    assert_eq!(
        refs["files"],
        json!([
            "./assets/audio/theme.hca",
            "./assets/effects/spark.ExportJson",
            "./assets/effects/spark.plist",
            "./assets/ui/brand.plist",
            "./assets/ui/nested.png",
            "./assets/ui/title.png"
        ])
    );
    assert_eq!(
        dispatch(
            "resolvedSceneRuntimeDictionaryPaths",
            &json!([scene.to_string(), "title"])
        )
        .unwrap(),
        json!([
            ["./assets/audio/theme.hca", "hca", "audio/theme.hca"],
            [
                "./assets/effects/spark.ExportJson",
                "exportjson",
                "effects/spark.exportjson"
            ],
            [
                "./assets/effects/spark.plist",
                "plist",
                "effects/spark.plist"
            ],
            ["./assets/ui/brand.plist", "plist", "ui/brand.plist"],
            ["./assets/ui/nested.png", "png", "ui/nested.png"],
            ["./assets/ui/title.png", "png", "ui/title.png"]
        ])
    );
    let mut scene = scene;
    let animation = &mut scene["assets"]["animation"]["spark"];
    animation["embedded_textures"] = json!([
        {"plist":"./assets/Effects/Spark.PLIST"},
        {"plist":"./assets/Effects/.scene_generated/stale.plist"},
    ]);
    let paths = dispatch(
        "resolvedSceneRuntimeDictionaryPaths",
        &json!([scene.to_string(), "title"]),
    )
    .unwrap();
    let paths = paths.as_array().unwrap();
    assert!(paths.contains(&json!([
        "./assets/Effects/Spark.PLIST",
        "plist",
        "Effects/spark.plist"
    ])));
    assert!(paths.contains(&json!([
        "./assets/Effects/.scene_generated/stale.plist",
        "plist",
        null
    ])));
    let part = json!({"file":"./assets/ui/cap.png","repeat":{"file":"./assets/ui/tile.png"},
        "edge_layout":{"mode":"separate","right":{"source":{"type":"plist_sprite","sprite":"edge.png",
            "plist":"./assets/ui/right.plist"}}}});
    scene["assets"]["ui"]["button"]["repeat"] = json!({
        "repeat_width":32,"press_scale":0.9,"state":{"idle":part,"on push":part}
    });
    scene["asset_order"]
        .as_array_mut()
        .unwrap()
        .push(json!("ui.button.repeat"));
    let paths = dispatch(
        "resolvedSceneDictionaryPaths",
        &json!([scene.to_string(), "title"]),
    )
    .unwrap();
    for path in ["cap.png", "tile.png", "right.plist"] {
        assert!(
            paths
                .as_array()
                .unwrap()
                .contains(&json!(format!("./assets/ui/{path}")))
        );
    }
    scene["assets"]["ui"]["button"]["repeat"]["state"]["on push"]["repeat"] = json!(null);
    assert!(
        dispatch(
            "resolvedSceneDictionaryPaths",
            &json!([scene.to_string(), "title"])
        )
        .is_err()
    );
}

#[test]
fn quest_checkpoint_write_record_remains_compatible_with_recovery() {
    use reorsg_client::assets::browser_policy::dispatch;
    let next = "a".repeat(64);
    let record = dispatch("createQuestCheckpointWrite", &json!([null, next])).unwrap();
    assert_eq!(
        record.as_str().unwrap(),
        format!(r#"{{"schema_version":1,"previous_sha256":null,"next_sha256":"{next}"}}"#)
    );
    let recovery = dispatch("questCheckpointWriteRecovery", &json!([record, next])).unwrap();
    assert_eq!(recovery, json!({"action":"finish","previous_sha256":null}));
    let selected = dispatch("createQuestCheckpointWrite", &json!([null, next, 4])).unwrap();
    assert_eq!(
        dispatch("questCheckpointWriteRecovery", &json!([selected, next])).unwrap(),
        json!({"action":"finish","previous_sha256":null,"party_id":4})
    );
    assert_eq!(
        dispatch("questCheckpointWriteRecovery", &json!([selected, null])).unwrap(),
        json!({"action":"finish","previous_sha256":null})
    );
    assert!(dispatch("createQuestCheckpointWrite", &json!([null, "bad"])).is_err());
}

#[test]
fn direct_import_batch_allows_pending_hash_and_requires_verified_commit() {
    use reorsg_client::assets::browser_policy::dispatch;
    let mut batch = json!({
        "schema_version":1, "operation_id":9, "job_id":8, "attempt_id":1,
        "dictionary_generation_id":3, "phase":"prepared",
        "items":[{
            "import_id":1, "mode":"direct", "candidate_group_sha256":null, "approved_at":42,
            "result_on_commit":null, "reason":null, "entries":[{
                "destination_path":"./assets/a.png", "new_sha256":null, "new_size_bytes":12,
                "previous_existed":false, "previous_sha256":null, "backup_path":null,
                "write_required":true
            }]
        }]
    });
    let validate = |batch: &serde_json::Value| dispatch("assetImportBatch", &json!([batch]));
    assert!(validate(&batch).is_ok());
    let mut competing = batch["items"][0].clone();
    competing["import_id"] = json!(2);
    batch["items"].as_array_mut().unwrap().push(competing);
    assert!(validate(&batch).is_err());
    batch["items"].as_array_mut().unwrap().pop();
    batch["phase"] = json!("committed");
    batch["items"][0]["result_on_commit"] = json!("new_saved");
    assert!(validate(&batch).is_err());
    batch["items"][0]["entries"][0]["new_sha256"] = json!("a".repeat(64));
    assert!(validate(&batch).is_ok());
    let repair = json!({
        "schema_version":1,"repair_id":10,"operation_id":9,"phase":"prepared","action":"repair",
        "scope_import_id":1,"base_phase":"committed","confirmed_at":null,"entries":[{
            "path":"./assets/a.png","expected_before_sha256":null,"expected_after_sha256":"a".repeat(64),
            "source_path":"./cache/temp/asset_repair/10/payload","import_id":1
        }]
    });
    let validate_repair =
        |plan: &serde_json::Value| dispatch("assetRepairOperation", &json!([plan, batch]));
    assert!(validate_repair(&repair).is_ok());
    let mut altered = repair.clone();
    altered["entries"][0]["source_path"] = json!("./cache/temp/asset_ops/8/repair/10/payload");
    assert!(validate_repair(&altered).is_err());
    altered = repair.clone();
    altered["entries"][0]["expected_after_sha256"] = json!("b".repeat(64));
    assert!(validate_repair(&altered).is_err());
    altered = repair.clone();
    altered["entries"][0]["expected_before_sha256"] = json!("a".repeat(64));
    assert!(validate_repair(&altered).is_err());
    batch["items"][0]["native_move"] = json!(true);
    assert!(validate(&batch).is_err());
}

#[test]
fn old_writer_can_only_drain_its_own_ticket_after_handover() {
    use reorsg_client::assets::browser_policy::dispatch;
    let record = json!({
        "schema_version":1, "writer_epoch":7, "state":"recovering",
        "tickets":[{
            "ticket_id":6, "writer_epoch":4, "operation_id":5, "worker_slot":0,
            "paths":["./assets/a.png", "./cache/temp/asset_ops/5/journal.json"],
            "state":"issued", "job_id":null, "attempt_id":null
        }]
    });
    let drain = |state: &serde_json::Value, epoch, slot| {
        dispatch(
            "drainAssetWriterTicket",
            &json!([state, {"ticket_id":6,"writer_epoch":epoch,"worker_slot":slot}]),
        )
    };
    assert!(drain(&record, 7, 0).is_err());
    assert!(drain(&record, 4, 1).is_err());
    let drained = drain(&record, 4, 0).unwrap();
    let mut expected = record.clone();
    expected["tickets"][0]["state"] = json!("drained");
    assert_eq!(drained, expected);
    assert!(drain(&drained, 4, 0).is_err());

    let checked = |state: &serde_json::Value| dispatch("assetWriterState", &json!([state]));
    let mut invalid = record.clone();
    invalid["tickets"][0]["paths"] = json!(["./assets/../a.png"]);
    assert!(checked(&invalid).is_err());
    invalid = record.clone();
    invalid["tickets"][0]["job_id"] = json!(9);
    assert!(checked(&invalid).is_err());
    invalid = record.clone();
    invalid["tickets"]
        .as_array_mut()
        .unwrap()
        .push(record["tickets"][0].clone());
    assert!(checked(&invalid).is_err());
}

#[test]
fn asset_operation_journal_binds_backup_and_destinations_to_the_operation() {
    use reorsg_client::assets::browser_policy::dispatch;
    let hash = "a".repeat(64);
    let mut record = json!({
        "schema_version":2, "operation_id":5, "kind":"multi_path_import", "phase":"staged",
        "entries":[
            {"destination_path":"./assets/a.png","new_sha256":hash,"new_size_bytes":2,
             "previous_existed":true,"backup_path":"./cache/temp/asset_ops/5/backup/0",
             "previous_sha256":hash},
            {"destination_path":"./assets/b.png","new_sha256":hash,"new_size_bytes":2,
             "previous_existed":false,"backup_path":null,"previous_sha256":null}
        ]
    });
    let validate = |record: &serde_json::Value, id| {
        dispatch("assetOperationJournal", &json!([record.to_string(), id]))
    };
    assert!(validate(&record, 5).is_ok());
    assert!(validate(&record, 6).is_err());
    record["entries"][0]["backup_path"] = json!("./cache/temp/asset_ops/6/backup/0");
    assert!(validate(&record, 5).is_err());
    record["entries"][0]["backup_path"] = json!("./cache/temp/asset_ops/5/backup/0");
    record["entries"][1]["destination_path"] = json!("./assets/a.png");
    assert!(validate(&record, 5).is_err());
    record["entries"][1]["destination_path"] = json!("./assets/dict/active.json");
    assert!(validate(&record, 5).is_err());
}

#[test]
fn dictionary_cannot_grant_managed_or_traversing_paths() {
    assert_eq!(
        dictionary(
            &json!({"directories":[],"files":{},"hash_groups":{}}),
            "png"
        )
        .unwrap(),
        json!([])
    );
    let entry = |path: &str| {
        let (directory, name) = path.rsplit_once('/').unwrap();
        json!({"directories":[format!("./assets/{directory}")],"files":{(name):[0]},"hash_groups":{}})
    };
    assert_eq!(
        dictionary(&entry("character/hero.png"), "png").unwrap(),
        json!(["character/hero.png"])
    );
    for path in [
        "../hero.png",
        "scene/hero.png",
        "assets/hero.png",
        "character/hero.jpg",
    ] {
        assert!(dictionary(&entry(path), "png").is_err());
    }
    assert!(!local_path("https://host.invalid/a"));
    assert!(!local_path("a%2fb"));
    assert!(!local_path("scene/ti\ttle.json"));
    assert!(!local_path("pkg/game.wasm\n"));
    for path in [
        "dict/sample.png",
        "asset_dictionary/sample.png",
        "quest/sample.png",
    ] {
        assert!(dictionary(&entry(path), "png").is_err());
    }
}
#[test]
fn dependency_resolution_rejects_ambiguous_neighbor_folders() {
    let root_paths = json!(["./assets/textures/hero.png"]);
    assert_eq!(
        resolve(
            "hero.png",
            "./assets/animation/unit.ExportJson",
            root_paths.as_array().unwrap()
        )
        .unwrap(),
        json!("./assets/textures/hero.png")
    );
    let paths = json!([
        "./assets/unit/textures/hero.png",
        "./assets/unit/images/hero.png"
    ]);
    assert_eq!(
        resolve(
            "hero.png",
            "./assets/unit/animation/unit.ExportJson",
            paths.as_array().unwrap()
        ),
        Err("Ambiguous animation dependency")
    );
    assert_eq!(
        resolve(
            "textures/hero.png",
            "./assets/unit/animation/unit.ExportJson",
            paths.as_array().unwrap()
        )
        .unwrap(),
        json!("./assets/unit/textures/hero.png")
    );
    let paths = json!([
        "./assets/unit/animation/hero.png",
        "./assets/unit/animation/sub/hero.png",
        "./assets/unit/textures/hero.png",
    ]);
    let base = "./assets/unit/animation/unit.ExportJson";
    assert_eq!(
        resolve("HERO.PNG", base, paths.as_array().unwrap()).unwrap(),
        json!("./assets/unit/animation/hero.png")
    );
    assert_eq!(
        resolve("textures/hero.png", base, paths.as_array().unwrap()).unwrap(),
        json!("./assets/unit/textures/hero.png")
    );
}

#[test]
fn dependency_resolution_checks_runtime_paths_before_lookup() {
    let valid_base = "./assets/animation/unit.ExportJson";
    let reserved = json!("./assets/data/hero.png");
    assert_eq!(
        resolve("hero.png", valid_base, &[reserved]),
        Err("Invalid dependency path")
    );
    assert_eq!(
        resolve("hero.png", "./assets/data/unit.ExportJson", &[]),
        Err("Invalid dependency path")
    );
}
#[test]
fn distribution_plan_separates_game_files_from_managed_assets() {
    let hash = "a".repeat(64);
    let value = json!({"version":hash,"files":[{"path":"web/a.js","sha256":hash,"size_bytes":0},{"path":"assets/scene/a.json","sha256":hash,"size_bytes":2}]});
    let plan = manifest(&value).unwrap();
    assert_eq!(plan["files"][0]["parts"], json!(["game", "web", "a.js"]));
    assert_eq!(plan["files"][0]["content_type"], "text/javascript");
    assert_eq!(
        plan["files"][1]["parts"],
        json!(["assets", "scene", "a.json"])
    );
}
#[test]
fn voice_names_resolve_only_through_valid_dictionary_entries() {
    use reorsg_client::assets::browser_policy::voice_reference;
    use serde_json::json;
    let dictionary = json!({"directories":["./assets/sound/voice"],"files":{"vo_char_1001_013_hca.hca":[0]},"hash_groups":{}});
    let paths = json!(["./assets/sound/voice/vo_char_1001_013_hca.hca"]);
    assert_eq!(
        voice_reference("voice/vo_char_1001_013_hca.hca", &dictionary).unwrap(),
        paths
    );
    assert_eq!(
        voice_reference("vo_char_1001_013", &dictionary).unwrap(),
        paths
    );
    let compact = json!({"directories":["./assets/sound/voice"],
        "files":{"vo_char_1001_013_hca.hca":[0]},"hash_groups":{}});
    assert_eq!(
        voice_reference("vo_char_1001_013", &compact).unwrap(),
        paths
    );
    assert!(voice_reference("missing", &dictionary).is_err());
    let effects =
        json!({"directories":["./assets/sound"],"files":{"fixture_hca.hca":[0]},"hash_groups":{}});
    let find = |reference| {
        reorsg_client::assets::browser_policy::dispatch(
            "effectReferenceText",
            &json!([effects.to_string(), reference]),
        )
        .unwrap()
    };
    assert_eq!(find("fixture"), json!(["./assets/sound/fixture_hca.hca"]));
    assert_eq!(find("./assets/sound/fixture_hca.hca"), find("fixture"));
    assert_eq!(find("./assets/elsewhere.hca"), json!([]));
    let mut invalid = dictionary.clone();
    invalid["directories"][0] = json!("./assets/../secret");
    assert!(voice_reference("vo_char_1001_013", &invalid).is_err());
}
#[test]
fn game_assets_source_pins_a_commit_without_a_release() {
    use reorsg_client::assets::release_source::source;
    let valid = json!({"schema_version":2,"commit_sha":"a".repeat(40),"release_tag":null});
    assert_eq!(source(&valid).unwrap(), valid);
    for invalid in [
        json!({"schema_version":1,"release_id":42,"release_tag":"fixture"}),
        json!({"schema_version":2,"commit_sha":"A".repeat(40),"release_tag":null}),
        json!({"schema_version":2,"commit_sha":"a".repeat(40),"release_tag":""}),
        json!({"schema_version":2,"commit_sha":"a".repeat(40)}),
    ] {
        assert!(source(&invalid).is_err());
    }
}
#[test]
fn distribution_wire_validation_rejects_duplicate_keys() {
    use reorsg_client::assets::browser_policy::dispatch;
    let hash = "a".repeat(64);
    let text = format!(
        r#"{{"version":"{hash}","files":[{{"path":"a.js","path":"b.js","size_bytes":1,"sha256":"{hash}"}}]}}"#
    );
    assert_eq!(dispatch("manifest", &json!([text])), Err("invalid_json"));
}
#[test]
fn schema_two_static_manifest_checks_build_id_and_root_paths() {
    use reorsg_client::assets::browser_policy::dispatch;
    let mut input = json!({"schema_version":2,"client_build_id":7,"files":[{
        "path":"./app.js","size_bytes":0,"sha256":"a".repeat(64),"required_for":"client"
    }]});
    let validate =
        |value: &serde_json::Value| dispatch("staticManifestV2", &json!([value.to_string()]));
    assert_eq!(validate(&input).unwrap()["client_build_id"], 7);
    input["files"].as_array_mut().unwrap().push(json!({
        "path":"./game_assets_manifest.json","size_bytes":3,"sha256":"b".repeat(64),"required_for":"client"
    }));
    assert_eq!(
        validate(&input).unwrap()["game_data"],
        json!([{"path":"game_assets_manifest.json","size_bytes":3,"sha256":"b".repeat(64)}])
    );
    input["client_build_id"] = json!(1u64 << 48);
    assert!(validate(&input).is_err());
    input["client_build_id"] = json!(7);
    input["files"][0]["path"] = json!("./../app.js");
    assert!(validate(&input).is_err());
    input["files"][0]["path"] = json!("./assets/memorial/json/collection/CUT.json");
    assert_eq!(
        validate(&input),
        Err("local_character_collection_in_distribution")
    );
    input["files"][0]["path"] = json!("./app.js");
    input["files"][0]["required_for"] = json!("quest");
    assert!(validate(&input).is_err());
}
#[test]
fn staged_client_and_game_assets_share_the_same_scene_bytes() {
    use reorsg_client::assets::browser_policy::dispatch;
    let path = "./assets/scene/title.json";
    let mut client = json!([{"path":path,"size_bytes":7,"sha256":"a".repeat(64)}]);
    let game = json!([{"path":path,"kind":"scene_json","size_bytes":7,"sha256":"a".repeat(64)}]);
    assert!(dispatch("sharedDistributionAssets", &json!([client, game])).is_ok());
    client[0]["sha256"] = json!("b".repeat(64));
    assert_eq!(
        dispatch("sharedDistributionAssets", &json!([client, game])),
        Err("static_game_assets_manifest_mismatch")
    );
    assert!(dispatch("sharedDistributionAssets", &json!([[], game])).is_err());
}
#[test]
fn dictionary_digest_list_covers_exactly_the_six_expected_paths() {
    use reorsg_client::assets::browser_policy::dispatch;
    let mut files: Vec<_> = ["png", "jpg", "hca", "usm", "plist", "exportjson"]
        .into_iter()
        .map(|ext| json!({"path":format!("{ext}/assets_dict.json"),"sha256":"a".repeat(64)}))
        .collect();
    let validate = |files: &[serde_json::Value]| {
        dispatch(
            "dictionaryDigests",
            &json!([json!({"files":files}).to_string()]),
        )
    };
    assert_eq!(validate(&files).unwrap()["png"], "a".repeat(64));
    assert!(validate(&files[..5]).is_err());
    files[5] = files[0].clone();
    assert!(validate(&files).is_err());
    files[5]["path"] = json!("../exportjson/assets_dict.json");
    assert!(validate(&files).is_err());
}
#[test]
fn raw_dictionary_validation_rejects_duplicate_paths_before_resolution() {
    use reorsg_client::assets::browser_policy::dispatch;
    let duplicate = r#"{"sample.png":{"path":"one.png","path":"two.png","paths":{}}}"#;
    assert!(dispatch("dictionaryText", &json!([duplicate, "png"])).is_err());
    assert!(dispatch("dictionaryText", &json!(["{}", "png"])).is_err());
    assert!(
        dispatch(
            "dictionaryText",
            &json!([
                r#"{"directories":["./assets"],"files":{" A..B .PNG":[0]},"hash_groups":{}}"#,
                "png"
            ])
        )
        .is_ok()
    );
    assert!(
        dispatch(
            "dictionaryText",
            &json!([r#"{"A.B.png":{"path":"../invalid.png","paths":{}}}"#, "png"])
        )
        .is_err()
    );
    let colliding_names = json!({
        "Sample.PNG": {"path":"one.png","paths":{}},
        "sample.png": {"path":"two.png","paths":{}},
    });
    assert!(dispatch("dictionary", &json!([colliding_names, "png"])).is_err());
    let colliding_paths = json!({
        "one.png": {"path":"Art/WORK.PNG","paths":{}},
        "two.png": {"path":"Art/work.png","paths":{}},
    });
    assert!(dispatch("dictionary", &json!([colliding_paths, "png"])).is_err());
    let icons = json!({"directories":["./assets/one","./assets/relocated","./assets/two"],"files":{"Icon.PNG":[1],"ambiguous.png":[0,2]},"hash_groups":{"ambiguous.png":{("a".repeat(64)):[0,2]}}});
    let resolved = dispatch("runtimeDictionaryText", &json!([icons.to_string(), "png"])).unwrap();
    assert_eq!(
        resolved["uniqueImageNames"],
        json!({"icon.png":"relocated/Icon.PNG"})
    );
    assert_eq!(
        dispatch("assetPathKey", &json!(["Art/WORK.PNG"])).unwrap(),
        "Art/work.png"
    );
    let compact = json!({"directories":["./assets", "./assets/Art", "./assets/maps"],
        "files":{"Single.PNG":[0],"Icon.PNG":[1],"icon.png":[2]},
        "hash_groups":{"Icon.PNG":{("a".repeat(64)):[1]},"icon.png":{("b".repeat(64)):[2]}}});
    let checked = dispatch(
        "runtimeDictionaryText",
        &json!([compact.to_string(), "png"]),
    )
    .unwrap();
    assert_eq!(
        checked["uniqueImageNames"],
        json!({"single.png":"Single.PNG"})
    );
    assert_eq!(
        checked["paths"],
        json!(["Art/Icon.PNG", "Single.PNG", "maps/icon.png"])
    );
    let plan = dispatch(
        "dictionaryImportPlan",
        &json!([compact.to_string(), "ICON.png", 1, "b".repeat(64), null]),
    )
    .unwrap();
    assert_eq!(plan["paths"], json!(["maps/icon.png"]));
    let mut shared = compact.clone();
    shared["hash_groups"]["icon.png"] = json!({("a".repeat(64)):[2]});
    let index = |value: &serde_json::Value| {
        reorsg_client::assets::browser_policy::SceneReferenceIndex::new(
            &value.to_string(),
            "png",
            Some(2),
        )
        .unwrap()
    };
    assert_eq!(index(&compact).name_content("ICON.png"), (2, None));
    assert_eq!(
        index(&shared).name_content("ICON.png"),
        (2, Some("a".repeat(64).as_str()))
    );
    assert_eq!(index(&shared).name_content("missing.png"), (0, None));
    let plan = dispatch(
        "dictionaryImportPlan",
        &json!([shared.to_string(), "icon.png", 1, "a".repeat(64), null, 2]),
    )
    .unwrap();
    assert_eq!(plan["paths"], json!(["Art/Icon.PNG", "maps/icon.png"]));
    let resolve = |dictionary: &serde_json::Value, name: &str, sha256: &str| {
        dispatch(
            "sceneAssetReferencePaths",
            &json!([dictionary.to_string(), "png", {"name":name,"sha256":sha256}]),
        )
    };
    assert_eq!(
        resolve(&compact, "ICON.PNG", &"b".repeat(64)).unwrap(),
        json!(["./assets/maps/icon.png"])
    );
    assert_eq!(
        resolve(&compact, "single.png", &"c".repeat(64)).unwrap(),
        json!(["./assets/Single.PNG"])
    );
    assert_eq!(
        resolve(&compact, "icon.png", &"c".repeat(64)),
        Err("dictionary_scene_hash_unavailable")
    );
    let mut moved = compact.clone();
    moved["directories"][2] = json!("./assets/relocated");
    assert_eq!(
        resolve(&moved, "icon.png", &"b".repeat(64)).unwrap(),
        json!(["./assets/relocated/icon.png"])
    );
    assert!(
        dispatch(
            "validateDictionaryReleaseText",
            &json!([compact.to_string(), "png", 2])
        )
        .is_ok()
    );
    assert!(
        dispatch(
            "validateDictionaryReleaseText",
            &json!([compact.to_string(), "png", 1])
        )
        .is_err()
    );
    assert!(dispatch("validateDictionaryReleaseText", &json!(["{}", "png", 2])).is_err());
    for indexes in [
        json!([]),
        json!([1, 1]),
        json!([3]),
        json!([1.5]),
        json!([2, 1]),
    ] {
        let mut invalid = compact.clone();
        invalid["files"]["Icon.PNG"] = indexes;
        assert!(dispatch("dictionary", &json!([invalid, "png"])).is_err());
    }
    let mut invalid = compact.clone();
    invalid["hash_groups"]["Icon.PNG"]["a".repeat(64)] = json!([2]);
    assert!(dispatch("dictionary", &json!([invalid, "png"])).is_err());
    let mut invalid = compact.clone();
    invalid["directories"][1] = json!("./assets/../outside");
    assert!(dispatch("dictionary", &json!([invalid, "png"])).is_err());
}

#[test]
fn dictionary_transition_preserves_names_and_group_topology_across_hash_changes() {
    use reorsg_client::assets::browser_policy::dispatch;
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let previous = json!({"directories":["./assets","./assets/first","./assets/second"],"files":{"shared.png":[0],"group.png":[1,2],"obsolete.png":[0]},"hash_groups":{"group.png":{a:[1,2]}}});
    let next = json!({"directories":["./assets","./assets/first","./assets/third"],"files":{"shared.png":[0],"group.png":[1,2],"new.png":[0]},"hash_groups":{"group.png":{b:[1,2]}}});
    assert_eq!(
        dispatch(
            "dictionaryTransition",
            &json!([previous.to_string(), next.to_string(), "png"])
        )
        .unwrap(),
        json!({"retained":["shared.png"],"recheck":["first/group.png"],"removed":["obsolete.png","second/group.png"],
        "added":["new.png","third/group.png"],"relocated":{"first/group.png":"group.png","second/group.png":"group.png"},
            "relocation_destinations":{"group.png":["first/group.png","third/group.png"]}})
    );
}

#[test]
fn import_resolves_all_paths_of_the_matching_hash_group() {
    use reorsg_client::assets::browser_policy::dispatch;
    let source_hash = "a".repeat(64);
    let custom_hash = "b".repeat(64);
    let paths = json!(["backdrop/sample.png", "portrait/sample.png"]);
    let text = json!({"directories":["./assets","./assets/Art","./assets/backdrop","./assets/portrait"],"files":{"sample.png":[2,3],"single.png":[0]," Hero  Image .PNG":[1]},"hash_groups":{"sample.png":{(source_hash.clone()):[2,3]}}})
    .to_string();
    let plan = |name: &str, size, hash: &str, selection: Option<&str>| {
        dispatch(
            "dictionaryImportPlan",
            &json!([text, name, size, hash, selection]),
        )
    };
    assert_eq!(
        plan("sample.png", 0, "", None).unwrap()["reason"],
        "empty_file"
    );
    assert_eq!(
        plan("SAMPLE.PNG", 1, &custom_hash, None).unwrap()["status"],
        "hash_mismatch"
    );
    assert_eq!(
        plan("sample.png", 1, &custom_hash, None).unwrap()["status"],
        "hash_mismatch"
    );
    assert_eq!(
        plan("sample.png", 1, &source_hash, None).unwrap()["paths"],
        paths
    );
    assert_eq!(
        plan("sample.png", 1, &custom_hash, Some(&source_hash)).unwrap(),
        json!({"status":"hash_mismatch"})
    );
    assert_eq!(
        plan("single.png", 1, &custom_hash, None).unwrap()["paths"],
        json!(["single.png"])
    );
    assert_eq!(
        plan(" hero  image .png", 1, &custom_hash, None).unwrap()["paths"],
        json!(["Art/ Hero  Image .PNG"])
    );
    for name in ["hero  image .png", " hero image .png"] {
        assert_eq!(
            plan(name, 1, &custom_hash, None).unwrap()["status"],
            "unmatched"
        );
    }
    for name in [
        "hero\timage.png",
        "hero\nimage.png",
        "hero\u{3000}image.png",
    ] {
        assert_eq!(
            plan(name, 1, &custom_hash, None).unwrap()["reason"],
            "invalid_name"
        );
    }
}
#[test]
fn character_rarity_uses_the_base_id_and_preserves_unresolved_rank() {
    use reorsg_client::assets::browser_policy::dispatch;
    for id in [1234, 11234, 21234, 1301234] {
        assert_eq!(
            dispatch("characterRarityPath", &json!([id])).unwrap(),
            "memorial/json/collection/1234.json"
        );
    }
    for (path, allowed) in [
        ("memorial/json/collection/1234.JSON", true),
        ("memorial/json/collection/01234.JSON", false),
    ] {
        assert_eq!(
            dispatch("assetImportCollectionDestination", &json!([path])).unwrap(),
            allowed
        );
    }
    assert!(
        dispatch(
            "assetImportCollectionDestination",
            &json!(["memorial/JSON/collection/1234.json"])
        )
        .is_err()
    );
    assert_eq!(
        dispatch(
            "characterCollectionRarity",
            &json!([r#"{"rank":"NORMAL"}"#])
        )
        .unwrap(),
        0
    );
    assert_eq!(
        dispatch(
            "characterCollectionRarity",
            &json!([r#"{"rank":"ULTRA RARE"}"#])
        )
        .unwrap(),
        4
    );
    for unresolved in [r#"{"rank":"normal"}"#, r#"{"rank":0}"#, "{}"] {
        assert!(
            dispatch("characterCollectionRarity", &json!([unresolved]))
                .unwrap()
                .is_null()
        );
    }
    let character_id = 1_302_007;
    for (count, name) in [
        (0, "card_n_2007_1.png"),
        (1, "card_n_2007_2.png"),
        (2, "card_n_2007_3.png"),
        (3, "card_n_2007_4.png"),
    ] {
        assert_eq!(
            dispatch("characterListIcon", &json!([character_id, count])).unwrap(),
            name
        );
    }
    for count in [json!(null), json!(-1), json!(4), json!(1.5)] {
        assert!(dispatch("characterListIcon", &json!([character_id, count])).is_err());
    }
    assert!(dispatch("characterListIcon", &json!([0, 0])).is_err());
    assert_eq!(
        dispatch("homeLeaderVoiceNumber", &json!([r#"{"charaNo":3008}"#])).unwrap(),
        3008
    );
}

#[test]
fn quest_routes_are_scoped_to_owned_manifest_entries_and_fail_per_feature() {
    use reorsg_client::assets::game_assets::quest_id;
    use reorsg_client::quest::categories::{
        MainStoryProgression, NormalQuestNumber, StoryPart, grand_key_cost,
    };
    for id in [1_000_001, 1_006_004, 1_100_001, 1_201_010, 1_302_060] {
        let parsed = NormalQuestNumber::from_id(id).unwrap();
        assert_eq!(parsed.quest_id(), Some(id));
        assert_eq!(quest_id(&format!("./assets/quest/{id}.json")), Ok(id));
    }
    for id in [
        1_000_000, 1_007_001, 1_000_005, 1_101_001, 1_204_001, 1_200_011, 1_302_061, 1_400_001,
        10_000_001,
    ] {
        assert!(NormalQuestNumber::from_id(id).is_none());
        assert!(quest_id(&format!("./assets/quest/{id}.json")).is_err());
    }
    assert_eq!(quest_id("./assets/quest/110001.json"), Ok(110001));
    for (part, incremental, episode, sid) in [
        (StoryPart::Hortensia1, 111, 1, Some(11101)),
        (StoryPart::Hortensia3, 151, 1, None),
        (StoryPart::Hortensia3, 195, 1, Some(19501)),
        (StoryPart::SideStory1, 251, 2, Some(25102)),
        (StoryPart::Zero, 0, 1, Some(110001)),
        (StoryPart::Reloaded, 16, 1, Some(111601)),
        (StoryPart::Reloaded, 26, 100, None),
    ] {
        assert_eq!(part.quest_id(incremental, episode, |_, _, _| true), sid);
    }
    assert_eq!(StoryPart::Zero.quest_id(0, 1, |_, _, _| false), None);
    let progression = MainStoryProgression::from_verified_parts(
        [&[11101, 11103, 11201], &[12301], &[13501, 19502]],
        &[110001, 110201],
        &[111601],
    )
    .unwrap();
    let state = |flags| {
        serde_json::json!({
            "quest_clear_flags":flags,
            "story_read_flags":{"11101":true},
        })
    };
    let empty = state(serde_json::json!({}));
    let cleared = |id| state(serde_json::json!({(format!("{id}.json")):true}));
    for (quest, predecessor) in [
        (11103, 11101),
        (11201, 11103),
        (12301, 11201),
        (13501, 12301),
        (19502, 13501),
        (110001, 19502),
        (110201, 110001),
        (111601, 110201),
    ] {
        assert_eq!(progression.is_unlocked(quest, &empty), Ok(Some(false)));
        assert_eq!(
            progression.is_unlocked(quest, &cleared(predecessor)),
            Ok(Some(true))
        );
    }
    assert_eq!(progression.is_unlocked(11101, &empty), Ok(Some(true)));
    assert_eq!(
        progression.is_unlocked(11103, &cleared(11103)),
        Ok(Some(true))
    );
    assert_eq!(progression.is_unlocked(11102, &cleared(11102)), Ok(None));
    assert!(
        progression
            .is_unlocked(11101, &serde_json::json!({}))
            .is_err()
    );
    assert!(
        progression
            .is_unlocked(11103, &state(serde_json::json!({"11101.json":false})))
            .is_err()
    );
    use reorsg_client::assets::browser_policy::{StoryAssetIndex, StoryLaunch};
    let dictionary = r#"{"directories":["./assets/adventure"],"files":{"AdvRedirectPage.html":[0]},"hash_groups":{}}"#;
    let approved = "./assets/adventure/AdvRedirectPage.html";
    let entries =
        StoryAssetIndex::from_dictionary(dictionary, "html", |path| path == approved).unwrap();
    let launch = StoryLaunch::for_quest(StoryPart::Zero, 110001, |_, chapter, episode| {
        (chapter, episode) == (0, 1)
    })
    .unwrap();
    assert!(StoryLaunch::for_quest(StoryPart::Reloaded, 110001, |_, _, _| true).is_none());
    assert!(StoryLaunch::for_quest(StoryPart::Hortensia3, 15101, |_, _, _| true).is_none());
    assert!(StoryLaunch::for_quest(StoryPart::Zero, 110002, |_, _, _| false).is_none());
    assert_eq!(launch.sid(), 110001);
    assert_eq!(
        launch.logical_reference(),
        "AdvRedirectPage.html?sid=110001&storyIndex=0"
    );
    assert_eq!(
        launch.resolve_entry(&entries, |path| {
            assert_eq!(path, approved);
            Ok(Some([2; 32]))
        }),
        Ok(approved)
    );
    assert_eq!(
        launch.resolve_entry(&entries, |_| Ok(None)),
        Err("unavailable_story_asset")
    );
    let compact = r#"{"directories":["./assets/adventure"],"files":{"AdvRedirectPage.html":[0]},"hash_groups":{}}"#;
    let compact_path = "./assets/adventure/AdvRedirectPage.html";
    let compact_index =
        StoryAssetIndex::from_dictionary(compact, "html", |path| path == compact_path).unwrap();
    assert_eq!(
        launch.resolve_entry(&compact_index, |_| Ok(Some([2; 32]))),
        Ok(compact_path)
    );
    let grouped = serde_json::json!({"directories":["./assets/adventure/first","./assets/adventure/second"],"files":{"AdvRedirectPage.html":[0,1]},"hash_groups":{"AdvRedirectPage.html":{("a".repeat(64)):[0,1]}}});
    let grouped = StoryAssetIndex::from_dictionary(&grouped.to_string(), "html", |_| true).unwrap();
    assert_eq!(
        launch.resolve_entry(&grouped, |_| Ok(Some([2; 32]))),
        Ok("./assets/adventure/first/AdvRedirectPage.html")
    );
    assert_eq!(
        launch.resolve_entry(&grouped, |path| {
            Ok(Some([u8::from(path.contains("/first/")); 32]))
        }),
        Err("ambiguous_story_asset")
    );
    assert_eq!(
        launch.resolve_entry(&grouped, |_| Ok(None)),
        Err("unavailable_story_asset")
    );
    let unapproved = StoryAssetIndex::from_dictionary(dictionary, "html", |_| false).unwrap();
    assert!(
        launch
            .resolve_entry(&unapproved, |_| panic!("Unapproved path was read"))
            .is_err()
    );
    assert!(StoryLaunch::for_episode(StoryPart::Zero, 0, 1, |_, _, _| false).is_none());
    for (floor, cost) in [
        (0, None),
        (1, Some(1)),
        (20, Some(1)),
        (21, Some(2)),
        (40, Some(2)),
        (41, Some(3)),
        (60, Some(3)),
        (61, None),
    ] {
        assert_eq!(grand_key_cost(floor), cost);
    }
    use reorsg_client::assets::game_assets::{manifest, sources};
    use std::collections::BTreeMap;

    let path = "./assets/data/quest/quest_routes.json";
    let quest = "./assets/quest/5.json";
    let entry = |path, kind| serde_json::json!({"path":path,"kind":kind,"size_bytes":20,"sha256":"a".repeat(64)});
    let manifest = manifest(
        &serde_json::json!({"schema_version":1,"files":[
            entry(path, "quest_routes_json"), entry(quest, "quest_json"),
        ]})
        .to_string(),
    )
    .unwrap();
    let read = |text: &str| {
        sources(
            &manifest,
            &BTreeMap::from([(path.to_owned(), text.to_owned())]),
        )
        .unwrap()
    };
    assert_eq!(read(r#"{"a":5,"b":5}"#).quest_routes.unwrap()["b"], 5);
    for invalid in [
        r#"{"a":6}"#,
        r#"{"":5}"#,
        r#"{"a":5,"a":5}"#,
        r#"{"a":null}"#,
    ] {
        let result = read(invalid);
        assert!(result.quest_routes.is_none());
        assert!(result.blockers.contains("invalid_quest_routes"));
        assert!(result.quest_paths.contains_key(&5));
    }
}
