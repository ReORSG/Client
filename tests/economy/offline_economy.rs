use reorsg_client::quest::storage::apply;
use serde_json::{Value, json};

#[test]
fn gacha_button_names_match_only_the_three_draw_routes() {
    use reorsg_client::assets::gacha_source::{Currency, button_draw};
    for (code, kind, draws) in [
        ("rare_gacha_1", "rare", 1),
        ("rare_gacha_10", "rare", 10),
        ("normal_gacha", "normal", 0),
    ] {
        assert_eq!(button_draw(code), Some((kind, draws)));
    }
    for code in [
        "",
        "normal_1",
        "normal_10",
        "rare_1",
        "rare_10",
        "NORMAL_GACHA",
        "normal_gacha ",
    ] {
        assert_eq!(button_draw(code), None);
    }
    for (balance, draws) in [
        (0, 0),
        (99, 0),
        (100, 1),
        (199, 1),
        (200, 2),
        (899, 8),
        (900, 9),
        (999, 9),
        (1000, 10),
        (1001, 10),
        (2000, 10),
    ] {
        assert_eq!(Currency::knight_point_draws(balance), draws);
    }
}

#[test]
fn initial_economy_grants_only_zero_bp_characters_in_id_order() {
    use game_logic::model::{CharacterAttribute, Rarity, SpeedRank};
    use reorsg_client::assets::{character_source, game_assets::Sources};
    use reorsg_client::quest::character_growth::{self, EnhancementKuuGrade};
    use reorsg_client::quest::{
        data::OfflineItem,
        storage::{InitialOwnership, displayed_episode_level, initial_state, initial_state_for},
    };
    let header = "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n";
    assert_eq!(character_growth::maximum_level(1002), Some(99));
    assert_eq!(character_growth::maximum_level(11002), Some(120));
    assert_eq!(character_growth::maximum_level(21002), Some(120));
    assert_eq!(
        character_growth::experience_for_next_level(1002, 1),
        Some(1_020)
    );
    assert_eq!(character_growth::experience_for_next_level(1002, 99), None);
    assert_eq!(
        character_growth::experience_for_next_level(11002, 119),
        Some(2_200)
    );
    for (rarity, base) in [
        (Rarity::N, 100),
        (Rarity::R, 500),
        (Rarity::Sr, 1_000),
        (Rarity::Ssr, 5_000),
        (Rarity::Ur, 10_000),
    ] {
        assert_eq!(
            character_growth::character_material_experience(
                1002,
                rarity,
                2,
                CharacterAttribute::Slash,
                CharacterAttribute::Pierce
            ),
            Some(base * 2)
        );
        assert_eq!(
            character_growth::character_material_experience(
                1002,
                rarity,
                2,
                CharacterAttribute::Slash,
                CharacterAttribute::Slash
            ),
            Some(base * 3)
        );
    }
    for (grade, expected) in [
        (EnhancementKuuGrade::Normal, 7_500),
        (EnhancementKuuGrade::Plus, 11_250),
        (EnhancementKuuGrade::DoublePlus, 15_000),
    ] {
        assert_eq!(
            character_growth::kuu_material_experience(
                grade,
                CharacterAttribute::Slash,
                CharacterAttribute::Slash
            ),
            expected
        );
    }
    for (level, awakening, expected) in [(1, 0, 100), (50, 1, 165), (99, 0, 200), (99, 3, 260)] {
        assert_eq!(
            character_growth::growth_stat(1002, level, awakening, 100, 260),
            Some(expected)
        );
    }
    assert_eq!(
        character_growth::growth_stat(1002, 99, 3, 100, 261),
        Some(261)
    );
    assert_eq!(
        character_growth::growth_stat(1002, 99, 2, 100, 261),
        Some(240)
    );
    assert_eq!(
        character_growth::growth_stat(1002, 50, 1, 101, 261),
        Some(165)
    );
    assert_eq!(
        character_growth::enhancement_gold_cost(1002, 5, 3),
        Some(150)
    );
    assert_eq!(
        character_growth::advance_experience(1002, 1, 1_000, 1_055),
        Some(character_growth::ExperienceProgress {
            level: 3,
            experience: 5
        })
    );
    assert_eq!(
        character_growth::advance_experience(1002, 98, 0, u64::MAX),
        Some(character_growth::ExperienceProgress {
            level: 99,
            experience: 0
        })
    );
    assert_eq!(character_growth::awakening_stat_percent(u64::MAX), None);
    for (count, rank) in [
        (0, SpeedRank::A),
        (1, SpeedRank::APlus),
        (2, SpeedRank::SMinus),
        (3, SpeedRank::SsMinus),
    ] {
        assert_eq!(
            character_growth::awakening_speed(SpeedRank::A, SpeedRank::SsMinus, count),
            Some(rank)
        );
    }
    let duplicate = format!("{header}1009,0,0,100,1,1,1,1,1,0,0,0,0,0\n");
    assert!(
        character_source::parse(&duplicate)
            .err()
            .unwrap()
            .contains("duplicate SkillID")
    );
    let mut sources = Sources {
        characters: character_source::parse(&format!("{header}1009,0,0,100,1,1,1,1,0,0,0,0,0,0\n1002,0,1,100,1,1,1,1,0,0,0,0,0,0\n1003,0,0,100,1,1,1,1,0,0,0,0,0,0\n")).unwrap(),
        ..Default::default()
    };
    for id in 1..=4 {
        sources.items.insert(
            id.to_string(),
            OfflineItem {
                name: String::new(),
                icon_file_name: String::new(),
            },
        );
    }
    let initial = initial_state(&sources).unwrap();
    assert_eq!(initial["owned_characters"].as_array().unwrap().len(), 9999);
    let full = initial_state_for(&sources, InitialOwnership::FullComplete).unwrap();
    assert_eq!(
        full["owned_characters"][0],
        json!({"owned_instance_id":1,"character_id":1002,"level":99,"limit_break":3})
    );
    assert_eq!(
        full["episode_pt_by_character_id"],
        json!({"1002":7500,"1003":7500,"1009":7500})
    );
    let ranks = [(1002, 4), (1003, 0), (1009, 3)].into();
    let ur = initial_state_for(
        &sources,
        InitialOwnership::UltraAndSuperSuperRareComplete(&ranks),
    )
    .unwrap();
    assert_eq!(
        ur["episode_pt_by_character_id"],
        json!({"1002":7500,"1009":7500})
    );
    let missing_rank = [(1002, 4)].into();
    assert!(
        initial_state_for(
            &sources,
            InitialOwnership::UltraAndSuperSuperRareComplete(&missing_rank)
        )
        .is_err()
    );
    for (points, level) in [
        (0, 0),
        (499, 0),
        (500, 1),
        (1499, 1),
        (1500, 2),
        (2999, 2),
        (3000, 3),
        (4999, 3),
        (5000, 4),
        (7499, 4),
        (7500, 5),
        (u64::MAX, 5),
    ] {
        assert_eq!(displayed_episode_level(points), level);
    }
    {
        use reorsg_client::quest::{party::SavedParties, storage::economy_inventory};
        let mut state = initial.clone();
        state["owned_characters"][0]["level"] = json!(100);
        assert!(economy_inventory(&state).is_err());
        state["owned_characters"][0]["character_id"] = json!(11003);
        state["owned_characters"][0]["level"] = json!(120);
        state["owned_characters"][0]["limit_break"] = json!(3);
        assert!(economy_inventory(&state).is_ok());
        state["owned_characters"][0]["limit_break"] = json!(4);
        assert!(economy_inventory(&state).is_err());
        state["owned_characters"][0] = json!({"owned_instance_id":1,"character_id":1003});
        assert!(economy_inventory(&state).is_err());

        sources.formations.insert(
            1,
            reorsg_client::assets::formation_source::Formation {
                name: "Fixture".into(),
                description: String::new(),
                positions: [(1, None)].into(),
            },
        );
        let collection = json!({"schema_version":5,"revision":3,"parties":[
            {"party_id":1,"party_name":"<Fixture>","formation_id":1,"members":[{"owned_instance_id":1,"character_id":1003,
                "position_no":1,"ability_ids":[0,0]}]},
            {"party_id":2,"party_name":"","formation_id":1,"members":[{"owned_instance_id":2,"character_id":1003,
                "position_no":1,"ability_ids":[0,0]}]}
        ]});
        let saved = SavedParties::parse(&collection.to_string()).unwrap();
        assert_eq!(saved.available_ids(&initial, &sources).unwrap(), [1]);
        let projected =
            serde_json::to_value(saved.project(1, &initial, &sources).unwrap()).unwrap();
        assert_eq!(projected["revision"], 3);
        assert!(projected.get("party_name").is_none());
        assert_eq!(serde_json::to_value(&saved).unwrap(), collection);
        assert_eq!(
            projected["members"][0],
            json!({"character_id":1003,"position_no":1,"ability_ids":[0,0],"follower_character_ids":[0,0]})
        );
        assert!(saved.project(2, &initial, &sources).is_err());
        assert!(
            saved
                .validate_changes(Some(&saved), &initial, &sources)
                .is_ok()
        );
        assert!(saved.validate_changes(None, &initial, &sources).is_err());
        let mut old = collection.clone();
        old["schema_version"] = json!(4);
        assert!(SavedParties::parse(&old.to_string()).is_err());
        let mut missing_name = collection.clone();
        missing_name["parties"][0]
            .as_object_mut()
            .unwrap()
            .remove("party_name");
        assert!(SavedParties::parse(&missing_name.to_string()).is_err());
        missing_name["parties"][0]["party_name"] = json!(123);
        assert!(SavedParties::parse(&missing_name.to_string()).is_err());
        let mut with_capacity = collection.clone();
        with_capacity["parties"] = json!(
            (1..=8)
                .map(|id| {
                    let mut party = collection["parties"][0].clone();
                    party["party_id"] = json!(id);
                    party
                })
                .collect::<Vec<_>>()
        );
        assert!(SavedParties::parse(&with_capacity.to_string()).is_ok());
        let mut ninth = collection["parties"][0].clone();
        ninth["party_id"] = json!(9);
        with_capacity["parties"].as_array_mut().unwrap().push(ninth);
        assert!(SavedParties::parse(&with_capacity.to_string()).is_err());
    }
    assert_eq!(initial["balances"], json!({"1":0,"2":0,"3":0,"4":0}));
    for (draws, cost) in [(1, 100), (10, 1000)] {
        let mut points = initial.clone();
        let args = json!(["KnightPoint", draws]);
        points["balances"]["3"] = json!(cost - 1);
        assert!(apply(points.clone(), "gachaPreflight", &args).is_err());
        points["balances"]["3"] = json!(cost);
        let quoted = apply(points, "gachaPreflight", &args).unwrap();
        assert_eq!(quoted["answer"]["currency_item"], "3");
        assert_eq!(quoted["answer"]["cost"], cost);
    }
    let mut points = initial.clone();
    points["balances"]["3"] = json!(999);
    let before = apply(points.clone(), "gachaPreflight", &json!(["KnightPoint", 9])).unwrap();
    assert_eq!(before["answer"]["cost"], 900);
    points["balances"]["3"] = json!(1000);
    assert!(
        apply(
            points.clone(),
            "gachaPreflight",
            &json!(["KnightPoint", 9, before["answer"]])
        )
        .is_err()
    );
    assert_eq!(
        apply(points, "gachaPreflight", &json!(["KnightPoint", 10])).unwrap()["answer"]["cost"],
        1000
    );
    assert_eq!(
        initial["owned_characters"][0],
        json!({"owned_instance_id":1,"character_id":1003,"level":1,"limit_break":0})
    );
    assert_eq!(
        initial["owned_characters"][1],
        json!({"owned_instance_id":2,"character_id":1009,"level":1,"limit_break":0})
    );
    assert_eq!(initial["next_owned_instance_id"], 3);
    let selected = json!([{"owned_instance_id":1,"character_id":1003,"locked":false}]);
    let locked = apply(
        initial.clone(),
        "setOwnedSaleLocks",
        &json!([selected, true, 0]),
    )
    .unwrap();
    assert_eq!(locked["state"]["owned_sale_locks"], json!({"1":true}));
    assert_eq!(
        locked["state"]["owned_characters"],
        initial["owned_characters"]
    );
    assert_eq!(
        locked["answer"],
        json!({"locked":true,"inventory_revision":1})
    );
    assert!(
        apply(
            locked["state"].clone(),
            "setOwnedSaleLocks",
            &json!([selected, true, 0])
        )
        .is_err()
    );
    assert!(
        apply(
            locked["state"].clone(),
            "setOwnedSaleLocks",
            &json!([[{"owned_instance_id":1,"character_id":1009,"locked":true}], false, 1]),
        )
        .is_err()
    );
    let mut catalog = reorsg_client::assets::catalog::Catalog::default();
    assert_eq!(
        catalog
            .owned_detail(&locked["state"], &json!(1), 1003, &Value::Null)
            .unwrap()["sale_locked"],
        true
    );
    for malformed in [None, Some(json!({"1":false})), Some(json!({"3":true}))] {
        let mut state = locked["state"].clone();
        state.as_object_mut().unwrap().remove("owned_sale_locks");
        if let Some(value) = malformed {
            state["owned_sale_locks"] = value;
        }
        assert!(
            catalog
                .owned_detail(&state, &json!(1), 1003, &Value::Null)
                .is_err()
        );
        assert!(
            catalog
                .owned_list(&state, &json!({"include_sale_locks":true}))
                .is_err()
        );
        assert!(
            apply(
                state,
                "setOwnedSaleLocks",
                &json!([[{"owned_instance_id":1,"character_id":1003,"locked":true}], false, 1])
            )
            .is_err()
        );
    }
    let path = "./assets/data/offline_items.csv";
    let csv = "ID,Name,IconFileName\n1,聖王石,\n2,ゴールド,\n3,騎士ポイント,\n4,騎士メダル,\n10, ,\n11,検証用アイテム,test_icon.png\n";
    catalog
        .validate(
            &json!({"schema_version":1,"files":[{
                "path":path,"kind":"offline_item_csv","size_bytes":csv.len(),"sha256":"a".repeat(64)
            }]})
            .to_string(),
            &json!({(path):csv}).to_string(),
        )
        .unwrap();
    let mut balances = initial.clone();
    balances["balances"]["8"] = json!(42);
    let rows = catalog.item_balances(&balances).unwrap();
    assert_eq!(
        rows[4],
        json!({"item_id":8,"name":"Item #8（Master未収録）","amount":42})
    );
    assert_eq!(rows[5], json!({"item_id":10,"name":"Item #10","amount":0}));
    assert_eq!(rows[6]["name"], catalog.offline_item_label(11));
    assert_eq!(catalog.offline_item_label(11), "検証用アイテム");
    assert_eq!(
        catalog.offline_item_icon_filename(11).as_deref(),
        Some("test_icon.png")
    );
    assert_eq!(catalog.offline_item_icon_filename(8), None);
    assert_eq!(catalog.offline_item_icon_filename(10), None);
    for invalid in ["../test_icon.png", "https://example.com/icon.png", "icon"] {
        assert!(
            reorsg_client::assets::offline_item_source::parse(&format!(
                "ID,Name,IconFileName\n11,Example,{invalid}\n"
            ))
            .is_err()
        );
    }
    assert!(
        reorsg_client::assets::offline_item_source::parse("ID,Name,Description\n11,Example,\n")
            .is_err()
    );
    assert_eq!(catalog.offline_item_label(2), "ゴールド");
    let mut saved = balances.clone();
    saved["episode_pt_by_character_id"] = json!({"1009":8,"10":3});
    saved["next_run_id"] = json!(13);
    saved["results"] = json!({
        "2":{"quest_run_id":2,"quest_id":8,"wave_index":1,"result_finalized":true,"outcome":"defeat"},
        "12":{"quest_run_id":12,"quest_id":9,"wave_index":2,"result_finalized":true,"outcome":"defeat"}
    });
    let progress =
        reorsg_client::quest::storage::home_progress(&saved, [1002, 1009].into_iter(), |id| {
            (id == 1009).then_some("Saved character")
        })
        .unwrap();
    assert_eq!(
        progress["episode"],
        json!([
            {"character_id":10,"name":null,"points":3},
            {"character_id":1002,"name":null,"points":0},
            {"character_id":1009,"name":"Saved character","points":8}
        ])
    );
    assert_eq!(progress["history"][0]["quest_run_id"], 12);
    assert_eq!(progress["history"][1]["quest_run_id"], 2);
    assert_eq!(
        catalog.home_progress(&saved, &Value::Null).unwrap()["balances"],
        json!(rows)
    );
    let mut damaged_history = saved.clone();
    damaged_history["next_run_id"] = json!(12);
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_err()
    );
    damaged_history["next_run_id"] = saved["next_run_id"].clone();
    damaged_history["results"]["12"]["wave_index"] = json!(0);
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_err()
    );
    damaged_history["results"]["12"] = json!({
        "quest_run_id":12,"quest_id":9,"result_finalized":true,"reward_applied":true,
        "reward_receipt_acknowledged":true,"fixed_rewards":[],"drops":[],
        "recovery_reductions":{"quest_run_id":12,"items":[],"episode":[{
            "character_id":1009,"before":8,"reduction":2
        }]}
    });
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_err()
    );
    // Applied IDs for deleted history remain in the ledger.
    damaged_history["applied_runs"] = json!([11, 12]);
    let mut labeled_history = damaged_history.clone();
    labeled_history["results"]["12"]["fixed_rewards"] = json!([{"item_id":8,"count":2}]);
    labeled_history["results"]["12"]["gold_reward"] = json!({"item_id":2,"count":3});
    labeled_history["results"]["12"]["recovery_reductions"]["items"] =
        json!([{"item_id":11,"before":5,"reduction":1}]);
    assert_eq!(
        catalog
            .home_progress(&labeled_history, &Value::Null)
            .unwrap()["itemLabels"],
        json!({"2":catalog.offline_item_label(2),"8":catalog.offline_item_label(8),
            "11":catalog.offline_item_label(11)})
    );
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_ok()
    );
    damaged_history["results"]["12"]["recovery_reductions"]["episode"] = json!({});
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_err()
    );
    damaged_history["results"]["12"]
        .as_object_mut()
        .unwrap()
        .remove("recovery_reductions");
    damaged_history["results"]["12"]["reward_applied"] = json!(false);
    assert!(
        catalog
            .home_progress(&damaged_history, &Value::Null)
            .is_err()
    );
    assert!(
        initial["owned_characters"].as_array().unwrap()[2..]
            .iter()
            .all(|slot| slot
                == &json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0}))
    );
    let mut funded = initial.clone();
    funded["balances"]["1"] = json!(50);
    funded["episode_pt_by_character_id"] = json!({"1003":7500});
    let issued = apply(funded, "allocateGacha", &json!([])).unwrap();
    let draw = json!([{
        "operation_id": issued["answer"], "currency":"HolyStone", "time_us":"1234",
        "seed":"9223372036854777042", "player_id":"9223372036854775808",
        "gacha_id":0, "manifest_sha256":"b".repeat(64),
        "game_assets_commit":"c".repeat(40), "table_path":"./assets/gacha/gacha_rare_0.json",
        "table_sha256":"a".repeat(64), "character_ids":vec![1003;10],
        "verified_ranks":{"1003":2}
    }]);
    assert!(apply(initial.clone(), "commitGacha", &draw).is_err());
    let mut missing_rank = draw.clone();
    missing_rank[0]["verified_ranks"] = json!({});
    assert_eq!(
        apply(issued["state"].clone(), "commitGacha", &missing_rank).unwrap_err(),
        "正式rankを確認できないため、ガチャの取得を確定できません。"
    );
    let mut disabled = issued["state"].clone();
    disabled["auto_sale_lock_min_rank"] = Value::Null;
    assert!(apply(disabled.clone(), "commitGacha", &missing_rank).is_err());
    assert!(apply(disabled, "commitGacha", &draw).is_ok());
    for (field, invalid) in [
        ("player_id", json!(u64::MAX.to_string())),
        ("seed", json!("43")),
        ("manifest_sha256", json!("bad")),
        ("gacha_id", json!(1)),
        ("character_ids", json!([999])),
        ("character_ids", json!([31001])),
    ] {
        let mut invalid_draw = draw.clone();
        invalid_draw[0][field] = invalid;
        assert!(apply(issued["state"].clone(), "commitGacha", &invalid_draw).is_err());
    }
    let mut future = initial.clone();
    future["last_gacha_time_us"] = json!("9007199254740992");
    assert_eq!(
        apply(future.clone(), "gachaClock", &json!([1.5])).unwrap()["answer"],
        "9007199254740993"
    );
    assert!(apply(future.clone(), "gachaClock", &json!([-0.1])).is_err());
    assert!(
        apply(
            future.clone(),
            "gachaClock",
            &json!([9_007_199_254_740.992f64])
        )
        .is_err()
    );
    future["last_gacha_time_us"] = json!("1500");
    assert_eq!(
        apply(future.clone(), "gachaClock", &json!([1.5])).unwrap()["answer"],
        "1501"
    );
    future["last_gacha_time_us"] = json!(u64::MAX.to_string());
    assert!(apply(future, "gachaClock", &json!([1.5])).is_err());
    let mut full = issued["state"].clone();
    for index in 0..9990 {
        full["owned_characters"][index] =
            json!({"owned_instance_id":index + 1,"character_id":1003,"level":1,"limit_break":0});
    }
    full["next_owned_instance_id"] = json!(9991);
    assert!(apply(full.clone(), "commitGacha", &draw).is_err());
    full["owned_characters"][9989] =
        json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0});
    assert!(apply(full, "commitGacha", &draw).is_ok());
    let committed = apply(issued["state"].clone(), "commitGacha", &draw).unwrap();
    let mut with_settings = issued["state"].clone();
    let defaults = json!({"quest_arena_ability_ids":[0,0],"guild_battle_ability_ids":[0,0],
        "follower_owned_instance_ids":[0,0]});
    with_settings["owned_unit_settings"] = json!({"1":defaults,"2":defaults});
    with_settings["owned_unit_settings_revision"] = json!(1);
    let with_settings = apply(with_settings, "commitGacha", &draw).unwrap();
    assert_eq!(with_settings["state"]["owned_unit_settings"]["3"], defaults);
    assert_eq!(with_settings["state"]["owned_unit_settings_revision"], 2);
    let replay = apply(with_settings["state"].clone(), "commitGacha", &draw).unwrap();
    assert_eq!(
        replay["state"]["owned_unit_settings"],
        with_settings["state"]["owned_unit_settings"]
    );
    assert_eq!(replay["state"]["owned_unit_settings_revision"], 2);
    let mut damaged_settings = issued["state"].clone();
    damaged_settings["owned_unit_settings"] = json!({"1":defaults});
    damaged_settings["owned_unit_settings_revision"] = json!(1);
    assert!(apply(damaged_settings, "commitGacha", &draw).is_err());
    let mut ranked_draw = draw.clone();
    ranked_draw[0]["verified_ranks"] = json!({"1003":3});
    let auto_locked = apply(issued["state"].clone(), "commitGacha", &ranked_draw).unwrap();
    assert_eq!(
        auto_locked["state"]["owned_sale_locks"]
            .as_object()
            .unwrap()
            .len(),
        10
    );
    assert!(auto_locked["state"]["owned_sale_locks"].get("1").is_none());
    let settings = apply(
        auto_locked["state"].clone(),
        "setAutoSaleLockRank",
        &json!([null, "SUPER SUPER RARE"]),
    )
    .unwrap();
    assert_eq!(settings["answer"], Value::Null);
    assert_eq!(
        settings["state"]["owned_sale_locks"],
        auto_locked["state"]["owned_sale_locks"]
    );
    assert_eq!(
        committed["state"]["episode_pt_by_character_id"],
        json!({"1003":7500})
    );
    let quote_args = json!(["HolyStone", 10]);
    let quote = apply(issued["state"].clone(), "gachaPreflight", &quote_args).unwrap();
    let inventory_quote =
        apply(issued["state"].clone(), "gachaInventoryQuote", &quote_args).unwrap();
    assert_eq!(inventory_quote["answer"]["quote"], quote["answer"]);
    assert_eq!(
        inventory_quote["answer"]["inventory"],
        issued["state"]["owned_characters"]
    );
    let mut commit_args = json!([
        ["HolyStone", 10, quote["answer"], issued["answer"]],
        draw[0]
    ]);
    let combined = apply(issued["state"].clone(), "commitQuotedGacha", &commit_args).unwrap();
    assert_eq!(combined["state"], committed["state"]);
    assert_eq!(combined["answer"]["receipt"], committed["answer"]);
    assert_eq!(
        combined["answer"]["inventory"],
        committed["state"]["owned_characters"]
    );
    commit_args[0][2]["balance_revision"] = json!(999);
    assert!(apply(issued["state"].clone(), "commitQuotedGacha", &commit_args).is_err());
    assert_eq!(committed["answer"]["player_id"], "9223372036854775808");
    assert_eq!(committed["answer"]["manifest_sha256"], "b".repeat(64));
    assert_eq!(committed["answer"]["gacha_id"], 0);
    assert_eq!(committed["answer"]["currency"], "HolyStone");
    assert_eq!(committed["state"]["balances"]["1"], 0);
    let mut last_ids = issued["state"].clone();
    const LAST_ID: u64 = 9_007_199_254_740_991;
    last_ids["next_gacha_operation_id"] = json!(LAST_ID);
    last_ids["next_owned_instance_id"] = json!(LAST_ID);
    assert!(
        apply(
            last_ids.clone(),
            "gachaPreflight",
            &json!(["HolyStone", 10])
        )
        .is_err()
    );
    let last_ids = apply(last_ids, "allocateGacha", &json!([])).unwrap()["state"].clone();
    assert_eq!(last_ids["next_gacha_operation_id"], 0);
    let mut last_draw = draw.clone();
    last_draw[0]["operation_id"] = json!(LAST_ID);
    last_draw[0]["character_ids"] = json!([1003]);
    let last = apply(last_ids, "commitGacha", &last_draw).unwrap();
    assert_eq!(last["answer"]["awarded"][0]["owned_instance_id"], LAST_ID);
    assert_eq!(last["state"]["next_owned_instance_id"], 0);
    assert_eq!(
        apply(last["state"].clone(), "commitGacha", &last_draw).unwrap(),
        last
    );
    let mut at_capacity = last["state"].clone();
    at_capacity["gacha_receipts"]["1"] = committed["answer"].clone();
    for (index, slot) in at_capacity["owned_characters"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        if slot["owned_instance_id"] == 0 {
            *slot = json!({"owned_instance_id":index + 1,"character_id":1003,"level":1,"limit_break":0});
        }
    }
    let history = apply(at_capacity.clone(), "gachaReceiptHistory", &json!([])).unwrap();
    assert_eq!(history["answer"]["ids"], json!([LAST_ID, 1]));
    assert_eq!(history["answer"]["latest"], last["answer"]);
    assert_eq!(history["state"], at_capacity);
    let receipt = apply(at_capacity.clone(), "gachaReceipt", &json!([1])).unwrap();
    assert_eq!(receipt["answer"], committed["answer"]);
    assert_eq!(receipt["state"], at_capacity);
    let inventory = apply(at_capacity.clone(), "economyInventory", &json!([])).unwrap();
    assert_eq!(inventory["answer"], at_capacity["owned_characters"]);
    assert_eq!(inventory["state"], at_capacity);
    let snapshot = apply(at_capacity.clone(), "economySnapshot", &json!([])).unwrap();
    assert_eq!(snapshot["answer"]["history"], history["answer"]);
    assert_eq!(snapshot["answer"]["inventory"], inventory["answer"]);
    assert_eq!(snapshot["answer"]["balances"], at_capacity["balances"]);
    let combined = apply(
        at_capacity.clone(),
        "gachaReceiptSnapshot",
        &json!([1, true]),
    )
    .unwrap();
    assert_eq!(combined["answer"]["receipt"], receipt["answer"]);
    assert_eq!(combined["answer"]["history"], history["answer"]);
    assert_eq!(combined["state"], at_capacity);
    let missing = apply(
        at_capacity.clone(),
        "gachaReceiptSnapshot",
        &json!([2, false]),
    )
    .unwrap();
    assert!(missing["answer"].is_null());
    assert_eq!(
        committed["state"]["owned_characters"][2],
        json!({"owned_instance_id":3,"character_id":1003,"level":1,"limit_break":0})
    );
    assert_eq!(
        committed["state"]["owned_characters"][11],
        json!({"owned_instance_id":12,"character_id":1003,"level":1,"limit_break":0})
    );
    assert_eq!(
        apply(committed["state"].clone(), "commitGacha", &draw).unwrap(),
        committed
    );
    let mut corrupt_receipt = committed["state"].clone();
    corrupt_receipt["gacha_receipts"]["1"]["seed"] = json!("0");
    assert!(apply(corrupt_receipt.clone(), "latestGachaReceipt", &json!([])).is_err());
    assert!(apply(corrupt_receipt.clone(), "gachaReceipt", &json!([1])).is_err());
    assert!(apply(corrupt_receipt, "commitGacha", &draw).is_err());
    let rows = (0..=2)
        .flat_map(|flag| (1000..5000).map(move |base| flag * 10_000 + base))
        .map(|id| format!("{id},0,0,100,1,1,1,1,0,0,0,0,0,0\n"))
        .collect::<String>();
    sources.characters = character_source::parse(&format!("{header}{rows}")).unwrap();
    assert!(initial_state(&sources).is_err());
}
