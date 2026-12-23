use reorsg_client::assets::game_assets::manifest;
use serde_json::json;

fn entry(kind: &str, path: &str) -> String {
    json!({"schema_version":1,"files":[{"kind":kind,"path":path,"size_bytes":1,"sha256":"a".repeat(64)}]}).to_string()
}

#[test]
fn distribution_cannot_claim_local_character_collection_paths() {
    for path in [
        "./assets/memorial/json/collection/CUT.json",
        "./assets/Memorial/Json/Collection/50123.json",
    ] {
        for kind in ["repository_data", "display_dictionary"] {
            assert!(matches!(
                manifest(&entry(kind, path)),
                Err(error) if error == "local_character_collection_in_distribution"
            ));
        }
    }
    assert!(
        manifest(&entry(
            "display_dictionary",
            "./assets/fixture_mapping.json"
        ))
        .is_ok()
    );
}

#[test]
fn quest_skill_logic_is_derived_only_from_the_master_csv() {
    use reorsg_client::assets::master_source::parse_published_csv;
    let skills = parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "1,,,FLAT_ENEMY_ONE_ATTACK,FRIEND_CANCEL_ABNORMAL+SELF_DAMAGE,1,0,0,42\n",
        "2,,,FLAT_ENEMY_ONE_ATTACK,,1,0,0,42\n",
        "3,,,FLAT_RND_3,SELF_DAMAGE,1,0,0,42\n",
        "4,,,SELF_COUNTER,,0,0,0,42\n5,,,SELF_TAUNT,,0,0,0,42\n6,,,FOLLOW_UP_FRIEND_ATTACK,,0,0,0,42\n",
        "7,,,ENEMY_ONE_ATTACK,,1,0,0,42\n",
    )).unwrap();
    let derived: Vec<_> = skills
        .iter()
        .map(|s| (s.fixed_damage_ability_enabled(), s.reaction_rate_permille()))
        .collect();
    assert_eq!(
        derived,
        [
            (Some(false), None),
            (Some(true), None),
            (Some(true), None),
            (None, Some(1000)),
            (None, Some(1000)),
            (None, Some(1000)),
            (None, None),
        ]
    );
    assert!(
        manifest(&entry(
            "skill_quest_logic_json",
            "./assets/data/skill/skill_quest_logic.json"
        ))
        .is_err()
    );
}

#[test]
fn permanent_gacha_failures_are_separate_from_quest_readiness() {
    use reorsg_client::assets::catalog::Catalog;
    use reorsg_client::assets::game_assets::sources;
    use std::collections::BTreeMap;
    let path = "./assets/gacha/gacha_rare_0.json";
    let manifest_text = entry("gacha_json", path);
    let files = BTreeMap::from([(path.to_owned(), "{".to_owned())]);
    let parsed = sources(&manifest(&manifest_text).unwrap(), &files).unwrap();
    assert!(parsed.gacha_blockers[path].contains("invalid_gacha_table"));
    assert!(!parsed.gacha_blockers[path].contains("missing_gacha_table"));
    let incomplete = sources(&manifest(&manifest_text).unwrap(), &BTreeMap::new()).unwrap();
    assert!(incomplete.gacha_blockers[path].contains("unavailable_gacha_table"));
    assert!(!incomplete.gacha_blockers[path].contains("missing_gacha_table"));
    assert!(
        parsed.gacha_blockers["./assets/gacha/gacha_normal_0.json"].contains("missing_gacha_table")
    );
    assert!(
        !parsed
            .blockers
            .iter()
            .any(|blocker| blocker.contains("gacha"))
    );
    let mut catalog = Catalog::default();
    catalog
        .validate(&manifest_text, &serde_json::to_string(&files).unwrap())
        .unwrap();
    assert_eq!(catalog.gacha_ready("rare", 0)["ok"], false);
    assert_eq!(catalog.gacha_ready("rare", 1)["kind"], "not_in_scope");
    assert!(catalog.gacha_draw_input("rare", 0, None).is_err());

    let characters = "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n";
    let characters =
        [1001, 11001, 1003, 1004]
            .into_iter()
            .fold(characters.to_owned(), |mut csv, id| {
                use std::fmt::Write;
                writeln!(csv, "{id},0,1,100,1,1,1,1,0,0,0,0,0,0").unwrap();
                csv
            });
    let rows = [
        ("./assets/data/character/character_master.csv", "character_csv", characters),
        ("./assets/data/items.csv", "offline_item_csv", format!("ID,Name,IconFileName\n1,{},\n",
            reorsg_client::assets::offline_item_source::known_name(1).unwrap())),
        ("./assets/data/skill/skill_master.csv", "skill_csv",
         "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n1,,,ENEMY_ONE_ATTACK,,1,0,0,42\n".into()),
        (path, "gacha_json", r#"{"R":[1001],"SR":[11001],"SSR":[1003],"UR":[1004]}"#.into()),
    ];
    let manifest_text = json!({"schema_version":1,"files": rows.iter().map(|(path,kind,text)| {
        json!({"path":path,"kind":kind,"size_bytes":text.len(),"sha256":"a".repeat(64)})
    }).collect::<Vec<_>>()});
    let files: BTreeMap<_, _> = rows
        .into_iter()
        .map(|(path, _, text)| (path, text))
        .collect();
    catalog
        .validate(
            &manifest_text.to_string(),
            &serde_json::to_string(&files).unwrap(),
        )
        .unwrap();
    let input = catalog
        .gacha_draw_input("rare", 0, Some(&[1001, 11001]))
        .unwrap();
    assert_eq!(input["table_sha256"], "a".repeat(64));
    assert_eq!(input["currency"], "HolyStone");
    assert!(catalog.gacha_draw_input("rare", 0, Some(&[5])).is_err());
    let draw = catalog.gacha_draw("rare", 0, 10, 42).unwrap();
    assert_eq!(
        draw["character_ids"],
        json!([1001, 1001, 1001, 1001, 1001, 1001, 1001, 1001, 1001, 11001])
    );
    let mut files = files;
    let character = files
        .get_mut("./assets/data/character/character_master.csv")
        .unwrap();
    *character = character.replace("1001,0,1,", "1001,0,0,");
    catalog
        .validate(
            &manifest_text.to_string(),
            &serde_json::to_string(&files).unwrap(),
        )
        .unwrap();
    assert_eq!(catalog.gacha_ready("rare", 0)["ok"], false);
    assert!(catalog.gacha_draw("rare", 0, 10, 42).is_err());
}

#[test]
fn numeric_masters_require_kind_directories() {
    for kind in ["character", "skill", "ability", "tactics"] {
        let name = format!("{kind}_csv");
        assert!(
            manifest(&entry(
                &name,
                &format!("./assets/data/{kind}/{kind}_master.csv")
            ))
            .is_ok()
        );
        assert!(manifest(&entry(&name, &format!("./assets/data/{kind}_master.csv"))).is_err());
        assert!(manifest(&entry(&name, "./assets/data/other.csv")).is_err());
    }
    assert!(
        manifest(&entry(
            "formation_csv",
            "./assets/data/formation/formation.csv"
        ))
        .is_ok()
    );
    assert!(manifest(&entry("formation_csv", "./assets/formation/formation.csv")).is_err());
    assert!(manifest(&entry("offline_item_csv", "./assets/data/items.csv")).is_ok());
    assert!(manifest(&entry("enemy_json", "./assets/enemies.json")).is_err());
}

#[test]
fn duplicate_master_ids_report_all_physical_record_start_lines() {
    use reorsg_client::assets::master_diagnostics::inspect;
    let path = "./assets/data/skill/skill_master.csv";
    let records = "\u{feff}ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\r\n\
        001,name,\"line one\r\nline two\",ENEMY_ONE_ATTACK,,1,0,0,42\r\n\
        1,name,,ENEMY_ONE_ATTACK,,1,0,0,42\r\n\
        1,name,,ENEMY_ONE_ATTACK,,1,0,0,42\r\n\
        0,name,,ENEMY_ONE_ATTACK,,1,0,0,42\r\n\
        0,name,,ENEMY_ONE_ATTACK,,1,0,0,42\r\n\
        1,name,\"unterminated";
    let inventory = manifest(&entry("skill_csv", path)).unwrap();
    let files = std::collections::BTreeMap::from([(path.to_owned(), records.to_owned())]);
    let (groups, invalid) = inspect(&inventory, &files);
    let groups = serde_json::to_value(groups).unwrap();
    let invalid = serde_json::to_value(invalid).unwrap();
    assert_eq!(invalid[0]["code"], "invalid_csv");
    assert!(invalid[0].get("line").is_none());
    assert_eq!(groups.as_array().unwrap().len(), 1);
    assert_eq!(groups[0]["id"], 1);
    assert_eq!(groups[0]["count"], 3);
    assert_eq!(
        groups[0]["positions"],
        json!([
            {"path":path,"line":2}, {"path":path,"line":4}, {"path":path,"line":5}
        ])
    );
}

#[test]
fn invalid_character_variants_report_path_line_id_and_bp() {
    use reorsg_client::assets::{character_source, master_diagnostics::inspect};
    let path = "./assets/data/character/character_master.csv";
    let inventory = manifest(&entry("character_csv", path)).unwrap();
    let records = concat!(
        "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n",
        "1311234,0,12,100,1,1,1,1,0,0,0,0,0,0\n",
        "31234,0,13,100,1,1,1,1,0,0,0,0,0,0\n",
        "1311234,0,13,100,1,1,1,1,0,0,0,0,0,0\n",
        "999,0,0,100,1,1,1,1,0,0,0,0,0,0\n",
    );
    let files = std::collections::BTreeMap::from([(path.to_owned(), records.to_owned())]);
    let (duplicates, invalid) = inspect(&inventory, &files);
    assert_eq!(duplicates.len(), 1);
    assert_eq!(invalid.len(), 3);
    let invalid = serde_json::to_value(invalid).unwrap();
    assert_eq!(invalid[0]["path"], path);
    assert_eq!(
        invalid[0]["reason"],
        "line 2 CharacterID=1311234 BP=12: CharacterID variant BP does not match BP"
    );
    assert_eq!(
        invalid[1]["reason"],
        "line 3 CharacterID=31234 BP=13: unsupported CharacterID flag"
    );
    assert_eq!(
        invalid[2]["reason"],
        "line 5 CharacterID=999 BP=0: CharacterID base ID must have four digits"
    );
    assert!(
        character_source::parse(records)
            .err()
            .unwrap()
            .contains("line 2 CharacterID=1311234 BP=12")
    );
}

#[test]
fn client_display_inputs_use_their_own_manifest_kinds() {
    use reorsg_client::assets::game_assets::sources;
    use std::collections::BTreeMap;
    assert!(manifest(&entry("scene_json", "./assets/scene/title.json")).is_ok());
    assert!(manifest(&entry("scene_json", "./assets/scene/scene_index.json")).is_err());
    assert!(manifest(&entry("scene_json", "./assets/scene/nested/title.json")).is_ok());
    assert!(manifest(&entry("scene_json", "./assets/scene/Nested/title.json")).is_err());
    let scene_path = "./assets/scene/nested/title.json";
    let nested = manifest(&entry("scene_json", scene_path)).unwrap();
    let scene = json!({"version":2,"scene":"nested/title","assets":{"bgm":{},"se":{},"background":{},"animation":{},"ui":{"image":{},"button":{},"toggle button":{},"window":{}}},"asset_order":[],"critical":[],"prefetch":[]});
    assert!(
        sources(
            &nested,
            &BTreeMap::from([(scene_path.to_owned(), scene.to_string())])
        )
        .is_ok()
    );
    let repeated = json!({"schema_version":1,"files":[
        {"kind":"scene_json","path":scene_path,"size_bytes":1,"sha256":"a".repeat(64)},
        {"kind":"scene_json","path":"./assets/scene/title.json","size_bytes":1,"sha256":"a".repeat(64)}
    ]});
    assert!(manifest(&repeated.to_string()).is_ok());
    assert!(
        manifest(&entry(
            "fallback_asset",
            "./assets/fallback_assets/title.png"
        ))
        .is_ok()
    );
    assert!(manifest(&entry("fallback_asset", "./assets/materials/title.png")).is_err());
    let path = "./assets/display/collection.json";
    let manifest = manifest(&entry("display_dictionary", path)).unwrap();
    let files = |text: &str| BTreeMap::from([(path.to_owned(), text.to_owned())]);
    assert!(sources(&manifest, &files(r#"{"1001":50123}"#)).is_ok());
    for invalid in [r#"{"1001":-1}"#, r#"{"../1":4}"#, r#"{"1001":1,"1001":2}"#] {
        assert!(sources(&manifest, &files(invalid)).is_err());
    }
}
#[test]
fn auxiliary_paths_cannot_be_reclassified_as_reward_catalogs() {
    for (kind, path) in [
        (
            "character_quest_display_json",
            "./assets/data/character/character_quest_display.json",
        ),
        (
            "skill_quest_display_json",
            "./assets/data/skill/skill_quest_display.json",
        ),
    ] {
        assert!(manifest(&entry(kind, path)).is_ok());
        assert!(manifest(&entry("quest_rewards_json", path)).is_err());
    }
    for id in ["42", "042", "4294967296", "nested/42"] {
        assert!(
            manifest(&entry(
                "quest_metadata_json",
                &format!("./assets/data/quest_metadata/{id}.json")
            ))
            .is_err()
        );
    }
}
#[test]
fn distributed_display_dictionaries_reject_invalid_schema_and_missing_master_ids() {
    use reorsg_client::assets::game_assets::sources;
    use std::collections::BTreeMap;

    let path = "./assets/data/skill/skill_quest_display.json";
    let manifest = manifest(&entry("skill_quest_display_json", path)).unwrap();
    let validate = |text: &str| {
        sources(
            &manifest,
            &BTreeMap::from([(path.to_owned(), text.to_owned())]),
        )
    };
    assert!(validate(r#"{"schema_version":1,"skills":{}}"#).is_ok());
    assert_eq!(
        validate(r#"{"schema_version":1,"skills":{"7":{"voice":0,"skillcost":0}}}"#)
            .err()
            .as_deref(),
        Some("invalid_display_reference")
    );
    assert_eq!(
        validate(r#"{"schema_version":2,"skills":{}}"#)
            .err()
            .as_deref(),
        Some("invalid_display_dictionary")
    );
    assert!(validate(r#"{"schema_version":1,"skills":{},"skills":{}}"#).is_err());
}
