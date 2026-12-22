use reorsg_client::quest::definition;
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[test]
fn quest_party_rejects_variants_of_the_same_base_character() {
    use reorsg_client::quest::party::{Member, Snapshot};

    let mut party = Snapshot {
        formation_id: 1,
        members: vec![
            Member {
                character_id: 1234,
                position_no: 1,
                ability_ids: [0; 2],
                follower_character_ids: [0; 2],
            },
            Member {
                character_id: 1_311_234,
                position_no: 2,
                ability_ids: [0; 2],
                follower_character_ids: [0; 2],
            },
        ],
    };
    assert!(party.validate_structure().is_err());
    party.members[1].character_id = 1_311_235;
    assert!(party.validate_structure().is_ok());
}

#[test]
fn saved_party_checks_verified_equipment_and_preserves_slot_order() {
    use reorsg_client::assets::{
        ability_source::AbilitySource, character_source, formation_source::Formation,
        game_assets::Sources,
    };
    use reorsg_client::quest::checkpoint::{
        NormalHitModifiers, validate_saved_party, validate_saved_stats,
    };
    use reorsg_client::quest::{
        party_storage::{initial_quest_parties, prepare_initial_quest_economy},
        progress::OwnershipMode,
    };
    let initial_sources = Sources {
        items: reorsg_client::assets::offline_item_source::parse(
            "ID,Name,IconFileName\n1,聖王石,\n2,ゴールド,\n3,騎士ポイント,\n4,騎士メダル,\n",
        ).unwrap(),
        characters: character_source::parse(concat!(
            "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n",
            "1009,0,0,100,1,1,1,0,0,0,0,0,0,0\n",
            "1001,0,0,100,1,1,1,0,0,0,0,0,0,0\n",
            "1003,0,0,100,1,1,1,0,0,0,0,0,0,0\n",
            "1010,0,1,100,1,1,1,0,0,0,0,0,0,0\n",
            "1011,0,1,100,1,1,1,0,0,0,0,0,0,0\n"
        )).unwrap(),
        formations: [(1, Formation {
            name: String::new(), description: String::new(),
            positions: [(7, None), (2, None), (9, None), (4, None)].into(),
        })].into(),
        ..Default::default()
    };
    let ranks = [(1001, 2), (1003, 3), (1009, 1), (1010, 4), (1011, 2)].into();
    let complete =
        prepare_initial_quest_economy(&initial_sources, OwnershipMode::UrSsrComplete, &ranks)
            .unwrap();
    assert_eq!(complete.economy["ownership_mode"], "ur_ssr_complete");
    assert_eq!(complete.economy["next_owned_instance_id"], 5);
    for (index, character) in [1001, 1003, 1009, 1010].into_iter().enumerate() {
        assert_eq!(
            complete.economy["owned_characters"][index]["character_id"],
            character
        );
    }
    let mut missing_rank = ranks.clone();
    missing_rank.remove(&1011);
    assert!(
        prepare_initial_quest_economy(
            &initial_sources,
            OwnershipMode::UrSsrComplete,
            &missing_rank
        )
        .is_err()
    );
    let prepared =
        prepare_initial_quest_economy(&initial_sources, OwnershipMode::Standard, &ranks).unwrap();
    {
        use reorsg_client::quest::storage::apply;
        let state = &prepared.economy;
        let original = &state["leader"];
        let owned = &state["owned_characters"][1];
        let selection = json!({"owned_instance_id":owned["owned_instance_id"],"character_id":owned["character_id"]});
        let args = json!([selection, original, state["inventory_revision"]]);
        let changed = apply(state.clone(), "setLeader", &args).unwrap()["state"].clone();
        assert_eq!(changed["leader"], selection);
        assert_eq!(changed["quest_helper"], state["quest_helper"]);
        assert!(apply(changed, "setLeader", &args).is_err());
        assert!(
            apply(
                state.clone(),
                "setLeader",
                &json!([null, original, state["inventory_revision"]])
            )
            .is_err()
        );
    }
    {
        use reorsg_client::quest::{
            party_storage::{FollowerSelection, prepare_owned_followers},
            progress::OwnedCharacterReference,
        };
        let state = &prepared.economy;
        let reference = |owned_instance_id, character_id| OwnedCharacterReference {
            owned_instance_id,
            character_id,
        };
        let mut selection = FollowerSelection {
            body: reference(2, 1003),
            followers: [Some(reference(1, 1001)), Some(reference(3, 1009))],
            inventory_revision: state["inventory_revision"].as_u64().unwrap(),
            owned_unit_settings_revision: state["owned_unit_settings_revision"].as_u64().unwrap(),
        };
        let changed = prepare_owned_followers(state, &selection, &initial_sources, &ranks).unwrap();
        assert_eq!(
            changed["state"]["owned_unit_settings"]["2"]["follower_owned_instance_ids"],
            json!([1, 3])
        );
        assert_eq!(
            changed["state"]["owned_characters"],
            state["owned_characters"]
        );
        assert_eq!(
            changed["state"]["inventory_revision"],
            state["inventory_revision"]
        );
        assert!(
            prepare_owned_followers(&changed["state"], &selection, &initial_sources, &ranks)
                .is_err()
        );
        selection.followers[1] = Some(reference(2, 1003));
        assert!(prepare_owned_followers(state, &selection, &initial_sources, &ranks).is_err());
    }
    {
        use reorsg_client::quest::{
            deletion,
            party_storage::{
                normalize_initial_inventory, prepare_ownership_reset, prepare_placement_reset,
            },
        };
        let mut duplicate = prepared.economy.clone();
        let mut late = duplicate["owned_characters"][0].clone();
        late["owned_instance_id"] = json!(4);
        duplicate["owned_characters"][0] = late;
        duplicate["owned_characters"][3] = prepared.economy["owned_characters"][0].clone();
        duplicate["next_owned_instance_id"] = json!(5);
        duplicate["owned_unit_settings"]["4"] = duplicate["owned_unit_settings"]["1"].clone();
        duplicate["owned_sale_locks"]["4"] = json!(true);
        let saved = prepared.party_payload.to_string();
        let normalized = normalize_initial_inventory(&initial_sources, &duplicate, Some(&saved))
            .unwrap()
            .unwrap();
        assert_eq!(normalized["owned_characters"][0]["owned_instance_id"], 0);
        assert_eq!(normalized["owned_characters"][3]["owned_instance_id"], 1);
        assert!(normalized["owned_sale_locks"].get("4").is_none());
        assert!(
            normalize_initial_inventory(&initial_sources, &normalized, Some(&saved))
                .unwrap()
                .is_none()
        );
        let mut referenced = prepared.party_payload.clone();
        referenced["parties"][0]["members"][0]["owned_instance_id"] = json!(4);
        assert!(
            normalize_initial_inventory(
                &initial_sources,
                &duplicate,
                Some(&referenced.to_string())
            )
            .is_err()
        );
        let reset =
            prepare_placement_reset(&duplicate, "broken", &initial_sources, &ranks).unwrap();
        assert_eq!(reset.economy["owned_characters"][0]["owned_instance_id"], 0);
        assert_eq!(reset.economy["owned_characters"][3]["owned_instance_id"], 1);
        assert_eq!(reset.economy["next_owned_instance_id"], 5);
        assert_eq!(reset.party_payload["revision"], 1);
        let selection = json!({"categories":["party"],"assetPaths":[]});
        let control = deletion::initial_control();
        let reset = serde_json::to_value(reset).unwrap();
        let plan = deletion::prepare_with_ownership_reset(
            &duplicate,
            &control,
            &selection,
            &json!([]),
            &json!([]),
            &reset,
        )
        .unwrap();
        let committed = deletion::commit(duplicate, control, &plan, &plan).unwrap();
        let state = &committed["state"];
        let control = committed["control"].clone();
        assert!(deletion::resume_with_economy(&control, &json!([]), state).is_ok());
        assert_eq!(
            deletion::reset_inventory(state, &control).unwrap(),
            state["owned_characters"]
        );
        let control = deletion::progress(control, "settings/gacha/owned_characters.json").unwrap();
        assert!(deletion::finish(control.clone()).is_err());
        let control = deletion::progress(control, "party_reset_started").unwrap();
        assert!(deletion::resume_with_economy(&control, &json!([]), state).is_ok());
        let control = deletion::progress(control, "settings/quest_party.json").unwrap();
        assert!(deletion::finish(control).is_ok());
        let mut old_party = prepared.party_payload.clone();
        old_party["revision"] = json!(7);
        let reset = prepare_ownership_reset(
            &prepared.economy,
            &old_party.to_string(),
            &initial_sources,
            &ranks,
        )
        .unwrap();
        assert_eq!(reset.party_payload["revision"], 1);
        assert_eq!(reset.economy["owned_characters"][0]["owned_instance_id"], 4);
        assert_eq!(
            prepare_placement_reset(
                &prepared.economy,
                &old_party.to_string(),
                &initial_sources,
                &ranks
            )
            .unwrap()
            .party_payload["revision"],
            1
        );
    }
    assert!(
        prepared
            .verify_party_readback(&prepared.party_payload.to_string())
            .is_ok()
    );
    let mut incorrect = prepared.party_payload.clone();
    incorrect["parties"][7]["members"][0]["owned_instance_id"] = json!(99);
    use reorsg_client::quest::party_storage::SavedPlacementCollection;
    use reorsg_client::quest::party_storage::verify_initial_party_journal;
    let placement = SavedPlacementCollection::parse(&prepared.party_payload.to_string()).unwrap();
    assert_eq!(placement.parties.len(), 8);
    use reorsg_client::quest::party_storage::PlacementRevisions;
    let mut expected = PlacementRevisions {
        party_revision: 1,
        owned_unit_settings_revision: 1,
    };
    assert!(
        placement
            .verify_revisions(&prepared.economy, &expected)
            .is_ok()
    );
    expected.party_revision = 2;
    assert!(
        placement
            .verify_revisions(&prepared.economy, &expected)
            .is_err()
    );
    expected.party_revision = 1;
    expected.owned_unit_settings_revision = 2;
    assert!(
        placement
            .verify_revisions(&prepared.economy, &expected)
            .is_err()
    );
    let mut fitted = prepared.economy.clone();
    fitted["owned_unit_settings"]["2"]["follower_owned_instance_ids"] = json!([0, 1]);
    let cards = reorsg_client::assets::catalog::Catalog::default()
        .owned_list(&fitted, &json!({"include_card_marks":true,"quest_placement":prepared.party_payload.to_string()}))
        .unwrap();
    assert_eq!(cards[0]["card_marks"]["is_follower"], true);
    assert_eq!(cards[0]["card_marks"]["follower_count_1"], false);
    assert_eq!(cards[1]["card_marks"]["follower_count_1"], true);
    assert_eq!(cards[1]["card_marks"]["quest_setting"], true);
    assert_eq!(cards[2]["card_marks"]["leader"], true);
    assert_eq!(cards[2]["card_marks"]["helper"], true);
    assert!(cards[2]["card_marks"]["guild_setting"].is_null());
    assert_eq!(
        placement.follower_rank_ids(Some(1), &fitted).unwrap(),
        [1001, 1003].into()
    );
    let projected = placement
        .project(1, &fitted, &initial_sources, &ranks)
        .unwrap();
    assert_eq!(projected.members[1].character_id, 1003);
    assert_eq!(projected.members[1].follower_character_ids, [0, 1001]);
    let summary_followers =
        SavedPlacementCollection::summary_followers(&fitted, &initial_sources, &ranks).unwrap();
    assert_eq!(
        summary_followers[&2],
        projected.members[1].follower_character_ids
    );
    assert!(
        !SavedPlacementCollection::summary_followers(
            &fitted,
            &initial_sources,
            &Default::default()
        )
        .unwrap()
        .contains_key(&2)
    );
    let fixed = json!({"formation_id":projected.formation_id,"members":projected.members});
    let snapshot: reorsg_client::quest::party::Snapshot =
        serde_json::from_value(fixed.clone()).unwrap();
    assert_eq!(snapshot.follower_rank_ids(), [1001, 1003].into());
    assert!(snapshot.validate_follower_ranks(&ranks).is_ok());
    assert!(
        snapshot
            .validate_follower_ranks(&Default::default())
            .is_err()
    );
    let mut missing_follower_slots = fixed;
    missing_follower_slots["members"][0]
        .as_object_mut()
        .unwrap()
        .remove("follower_character_ids");
    assert!(
        serde_json::from_value::<reorsg_client::quest::party::Snapshot>(missing_follower_slots)
            .is_err()
    );
    let mut partly_stale = prepared.party_payload.clone();
    partly_stale["parties"][0]["members"][0]["owned_instance_id"] = json!(123);
    let partly_stale = SavedPlacementCollection::parse(&partly_stale.to_string()).unwrap();
    assert_eq!(
        partly_stale
            .available_ids(&fitted, &initial_sources, &ranks)
            .unwrap(),
        (2..=8).collect::<Vec<_>>()
    );
    let stats = projected.members[1].battle_stats(&initial_sources).unwrap();
    assert_eq!(stats.max_hp, 110.0);
    assert_eq!(stats.attack, 1.1);
    assert_eq!(stats.defense, 1.1);
    assert_eq!(
        stats.speed,
        initial_sources.characters[&1003]
            .battle_stats()
            .unwrap()
            .speed
    );
    fitted["owned_unit_settings"]["2"]["follower_owned_instance_ids"] = json!([2, 0]);
    assert!(
        placement
            .project(1, &fitted, &initial_sources, &ranks)
            .is_err()
    );
    let mut old = prepared.party_payload.clone();
    old["schema_version"] = json!(5);
    assert!(SavedPlacementCollection::parse(&old.to_string()).is_err());
    let mut obsolete = prepared.party_payload.clone();
    obsolete["parties"][0]["members"][0]["ability_ids"] = json!([0, 0]);
    assert!(SavedPlacementCollection::parse(&obsolete.to_string()).is_err());
    assert!(verify_initial_party_journal(&prepared.economy, &prepared.party_payload).is_ok());
    assert!(verify_initial_party_journal(&prepared.economy, &incorrect).is_err());
    let mut invalid_settings = prepared.economy.clone();
    invalid_settings["owned_unit_settings"]["1"]["follower_owned_instance_ids"] = json!([0, 99]);
    assert!(verify_initial_party_journal(&invalid_settings, &prepared.party_payload).is_err());
    let mut placements_with_alternative = prepared.party_payload.clone();
    placements_with_alternative["parties"][0]["members"]
        .as_array_mut()
        .unwrap()
        .retain(|member| member["owned_instance_id"] != 1);
    let placements_with_alternative =
        SavedPlacementCollection::parse(&placements_with_alternative.to_string()).unwrap();
    assert_eq!(
        placements_with_alternative
            .available_ids(&invalid_settings, &initial_sources, &ranks)
            .unwrap(),
        vec![1]
    );
    assert!(
        placements_with_alternative
            .project(2, &invalid_settings, &initial_sources, &ranks)
            .is_err()
    );
    invalid_settings["owned_unit_settings"]["1"] = Value::Null;
    assert!(verify_initial_party_journal(&invalid_settings, &prepared.party_payload).is_err());
    assert!(
        prepared
            .verify_party_readback(&incorrect.to_string())
            .is_err()
    );
    let duplicate_revision = format!(
        r#"{{"revision":1,{}"#,
        &prepared.party_payload.to_string()[1..]
    );
    assert!(prepared.verify_party_readback(&duplicate_revision).is_err());
    let economy = prepared.economy;
    assert_eq!(economy["progress_initialized"], true);
    assert_eq!(economy["ownership_mode"], "standard");
    assert_eq!(
        economy["leader"],
        json!({"owned_instance_id":3,"character_id":1009})
    );
    assert_eq!(economy["story_unlock_all"], false);
    assert_eq!(economy["first_reward_eligibility_lost"], false);
    use reorsg_client::quest::progress::{
        StoryViewingTarget, begin_story_viewing, complete_story_viewing,
    };
    let target = || StoryViewingTarget {
        quest_id: 11101,
        sid: 11101,
        party_id: 1,
        generation: 0,
        request_id: "view-1".into(),
        selection: Default::default(),
    };
    let mut viewing = economy.clone();
    begin_story_viewing(&mut viewing, target()).unwrap();
    assert_eq!(viewing["story_read_flags"]["11101"], true);
    assert_eq!(viewing["story_viewing_pending"]["completed"], false);
    use reorsg_client::quest::progress::check_story_quest_admission;
    assert!(check_story_quest_admission(&economy, &json!(11101)).is_ok());
    assert!(check_story_quest_admission(&viewing, &json!(11101)).is_err());
    use reorsg_client::quest::progress::story_viewing_recovery;
    assert_eq!(
        story_viewing_recovery(&viewing, 0).unwrap()["completed"],
        false
    );
    assert!(story_viewing_recovery(&viewing, 1).is_err());
    let mut entry_pending = viewing.clone();
    entry_pending["quest_entry_pending"] = json!({});
    assert!(story_viewing_recovery(&entry_pending, 0).unwrap().is_null());
    let pending = viewing.clone();
    let mut stale = target();
    stale.request_id = "old-view".into();
    assert!(complete_story_viewing(&mut viewing, &stale).is_err());
    assert!(begin_story_viewing(&mut viewing, target()).is_err());
    assert_eq!(viewing, pending);
    complete_story_viewing(&mut viewing, &target()).unwrap();
    assert_eq!(viewing["story_viewing_pending"]["completed"], true);
    assert!(check_story_quest_admission(&viewing, &json!(11101)).is_ok());
    assert!(check_story_quest_admission(&viewing, &json!(11103)).is_err());
    assert_eq!(
        story_viewing_recovery(&viewing, 0).unwrap()["completed"],
        true
    );
    assert!(complete_story_viewing(&mut viewing, &target()).is_err());
    assert_eq!(viewing["quest_clear_flags"], economy["quest_clear_flags"]);
    assert_eq!(viewing["balances"], economy["balances"]);
    use reorsg_client::quest::progress::cancel_completed_story_viewing;
    let mut in_progress = pending;
    assert!(cancel_completed_story_viewing(&mut in_progress, &target(), false).is_err());
    let completed = viewing.clone();
    use reorsg_client::quest::progress::renew_story_viewing_request;
    let mut renewal = completed.clone();
    let mut new_target = target();
    new_target.request_id = "view-2".into();
    new_target.party_id = 2;
    assert_eq!(
        renew_story_viewing_request(&mut renewal, "view-1", new_target),
        Ok(true)
    );
    assert!(complete_story_viewing(&mut renewal, &target()).is_err());
    assert_eq!(renewal["story_viewing_pending"]["target"]["party_id"], 2);
    use reorsg_client::quest::progress::{
        bind_story_viewing_checkpoint, bind_story_viewing_run, clear_story_viewing_after_start,
    };
    let mut started = completed.clone();
    started["next_run_id"] = json!(3);
    let durable = json!({"quest_id":11101,"quest_run_id":2});
    assert!(bind_story_viewing_checkpoint(&mut started, 0, 2, &durable).is_err());
    assert_eq!(
        bind_story_viewing_checkpoint(&mut started, 0, 1, &durable),
        Ok(true)
    );
    assert_eq!(
        bind_story_viewing_checkpoint(&mut started, 0, 1, &durable),
        Ok(false)
    );
    assert!(bind_story_viewing_run(&mut started, &target(), 1).is_err());
    assert!(
        clear_story_viewing_after_start(
            &mut started,
            0,
            &json!({"quest_id":11101,"quest_run_id":1})
        )
        .is_err()
    );
    assert!(!started["story_viewing_pending"].is_null());
    assert_eq!(
        clear_story_viewing_after_start(&mut started, 0, &durable),
        Ok(true)
    );
    assert_eq!(
        clear_story_viewing_after_start(&mut started, 0, &durable),
        Ok(false)
    );
    assert_eq!(started["story_read_flags"]["11101"], true);
    use reorsg_client::quest::progress::story_quest_return;
    assert_eq!(
        story_quest_return(&started, 2, &json!(11101)),
        Some(started["quest_return_pending"].clone())
    );
    assert!(story_quest_return(&started, 2, &json!(11103)).is_none());
    assert!(story_quest_return(&started, 1, &json!(11101)).is_none());
    use reorsg_client::quest::progress::finish_story_quest_return;
    let mut defeated = reorsg_client::quest::storage::apply(
        started.clone(),
        "finalizeDefeat",
        &json!([{"quest_run_id":2,"quest_id":11101,"wave_index":1}]),
    )
    .unwrap()["state"]
        .clone();
    let result = defeated["results"]["2"].clone();
    assert!(!finish_story_quest_return(&mut defeated, 1, 2, 11101));
    assert!(finish_story_quest_return(&mut defeated, 0, 2, 11101));
    assert!(defeated["quest_return_pending"].is_null());
    assert_eq!(defeated["results"]["2"], result);
    use reorsg_client::quest::progress::carry_story_quest_return_on_continue;
    let mut continued = started.clone();
    continued["quest_entry_pending"] = json!({"old_run_id":1,"new_run_id":3,"quest_id":11101});
    carry_story_quest_return_on_continue(&mut continued);
    assert_eq!(
        continued["quest_return_pending"],
        started["quest_return_pending"]
    );
    continued["quest_entry_pending"]["old_run_id"] = json!(2);
    carry_story_quest_return_on_continue(&mut continued);
    assert_eq!(continued["quest_return_pending"]["run_id"], 3);
    assert_eq!(
        continued["quest_return_pending"]["selection"],
        started["quest_return_pending"]["selection"]
    );
    let unrelated = reorsg_client::quest::storage::apply(
        started.clone(),
        "finalize",
        &json!([1, 11101, [], []]),
    )
    .unwrap();
    assert!(unrelated["answer"].get("return_context").is_none());
    assert_eq!(
        unrelated["state"]["quest_return_pending"],
        started["quest_return_pending"]
    );
    let finalized =
        reorsg_client::quest::storage::apply(started, "finalize", &json!([2, 11101, [], []]))
            .unwrap();
    assert_eq!(finalized["answer"]["return_context"]["run_id"], 2);
    assert!(finalized["state"]["quest_return_pending"].is_null());
    let receipt =
        reorsg_client::quest::storage::apply(finalized["state"].clone(), "receive", &json!([2]))
            .unwrap();
    assert_eq!(
        receipt["answer"]["return_context"],
        finalized["answer"]["return_context"]
    );
    assert!(cancel_completed_story_viewing(&mut viewing, &target(), true).is_err());
    assert!(cancel_completed_story_viewing(&mut viewing, &stale, false).is_err());
    assert_eq!(viewing, completed);
    cancel_completed_story_viewing(&mut viewing, &target(), false).unwrap();
    assert!(viewing["story_viewing_pending"].is_null());
    assert_eq!(viewing["story_read_flags"]["11101"], true);
    use reorsg_client::quest::progress::{
        ProgressStatus, enable_story_unlock_all, fixed_clear_reward_eligible,
    };
    let mut unlocked = economy.clone();
    assert!(enable_story_unlock_all(&mut unlocked, true).is_err());
    assert_eq!(unlocked, economy);
    unlocked["results"]["1"] = json!({"outcome":"clear","reward_receipt_acknowledged":false});
    let pending = unlocked.clone();
    assert!(enable_story_unlock_all(&mut unlocked, false).is_err());
    assert_eq!(unlocked, pending);
    unlocked = economy.clone();
    enable_story_unlock_all(&mut unlocked, false).unwrap();
    let mut expected = economy.clone();
    expected["story_unlock_all"] = json!(true);
    expected["first_reward_eligibility_lost"] = json!(true);
    assert_eq!(unlocked, expected);
    use reorsg_client::quest::categories::MainStoryProgression;
    let story = MainStoryProgression::from_verified_parts(
        [&[11101, 11103], &[12301], &[13501]],
        &[110001],
        &[111601],
    )
    .unwrap();
    assert_eq!(story.is_viewing_unlocked(11103, &economy), Ok(Some(false)));
    assert_eq!(story.is_viewing_unlocked(11103, &unlocked), Ok(Some(true)));
    assert_eq!(story.is_unlocked(11103, &unlocked), Ok(Some(false)));
    assert_eq!(story.is_viewing_unlocked(11102, &unlocked), Ok(None));
    unlocked["story_unlock_all"] = json!(false);
    assert_eq!(story.is_viewing_unlocked(11103, &unlocked), Ok(Some(false)));
    assert_eq!(fixed_clear_reward_eligible(&economy, 11103), Ok(true));
    assert_eq!(fixed_clear_reward_eligible(&unlocked, 11103), Ok(false));
    let mut cleared = economy.clone();
    cleared["quest_clear_flags"]["11103.json"] = json!(true);
    assert_eq!(fixed_clear_reward_eligible(&cleared, 11103), Ok(false));
    use reorsg_client::quest::storage::apply;
    unlocked["next_run_id"] = json!(2);
    let drop = json!({"item_id":1,"count":1});
    assert!(apply(unlocked.clone(), "finalize", &json!([1, 11103, [drop], []])).is_err());
    let pending = apply(unlocked, "finalize", &json!([1, 11103, [], [drop]])).unwrap();
    let received = apply(pending["state"].clone(), "receive", &json!([1])).unwrap();
    assert_eq!(received["state"]["balances"]["1"], 1);
    assert_eq!(received["state"]["quest_clear_flags"]["11103.json"], true);
    let mut invalid_progress = economy.clone();
    invalid_progress["leader"]["owned_instance_id"] = json!(2);
    assert!(ProgressStatus::from_economy(&invalid_progress).is_err());
    invalid_progress = economy.clone();
    invalid_progress["story_unlock_all"] = json!(true);
    assert!(ProgressStatus::from_economy(&invalid_progress).is_err());
    invalid_progress["first_reward_eligibility_lost"] = json!(true);
    assert!(ProgressStatus::from_economy(&invalid_progress).is_ok());
    invalid_progress
        .as_object_mut()
        .unwrap()
        .remove("first_reward_eligibility_lost");
    assert!(ProgressStatus::from_economy(&invalid_progress).is_err());
    assert!(
        prepare_initial_quest_economy(
            &initial_sources,
            OwnershipMode::Standard,
            &[(1001, 2), (1003, 3)].into(),
        )
        .is_err()
    );
    let empty_settings = json!({
        "quest_arena_ability_ids":[0,0],
        "guild_battle_ability_ids":[0,0],
        "follower_owned_instance_ids":[0,0],
    });
    assert_eq!(
        economy["owned_unit_settings"],
        json!({"1":empty_settings,"2":empty_settings,"3":empty_settings})
    );
    let initial = prepared.party_payload;
    assert_eq!(initial["schema_version"], 6);
    assert_eq!(initial["revision"], 1);
    let parties = initial["parties"].as_array().unwrap();
    assert_eq!(parties.len(), 8);
    for (index, party) in parties.iter().enumerate() {
        assert_eq!(
            party,
            &json!({"party_id":index + 1,"party_name":"","formation_id":1,"members":[
                {"owned_instance_id":1,"character_id":1001,"position_no":2},
                {"owned_instance_id":2,"character_id":1003,"position_no":4},
                {"owned_instance_id":3,"character_id":1009,"position_no":7}
            ]})
        );
    }
    let mut missing_owned = economy.clone();
    missing_owned["owned_characters"][1] =
        json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0});
    assert!(initial_quest_parties(&initial_sources, &missing_owned, 1).is_err());
    let ability = |effect: &str| AbilitySource {
        effect: effect.into(),
        allowed_attributes: vec![0],
        name: String::new(),
        description: String::new(),
        condition: if effect == "SELF_BUFF_ATK" {
            "ALWAYS".into()
        } else {
            String::new()
        },
        effect_level: 1,
    };
    let mut sources = Sources {
        characters: character_source::parse(concat!(
            "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n",
            "1009,0,0,100,1,1,1,1,0,0,0,0,0,0\n"
        )).unwrap(),
        formations: [(7, Formation {
            name: String::new(), description: String::new(), positions: [(2, None), (3, None)].into(),
        })].into(),
        abilities: [
            (12, ability("SELF_BUFF_ATK")), (15, ability("SELF_EVADE")),
            (16, AbilitySource { condition:"ON_LETHAL_DAMAGE".into(), effect_level:5,
                ..ability("SELF_SURVIVE_HP1") }),
            (17, AbilitySource { condition:"SCALE_WITH_ALLY_KO_COUNT".into(), effect_level:4,
                ..ability("SELF_BUFF_ATK") }),
            (18, AbilitySource { condition:"PERIODIC".into(), effect_level:8,
                ..ability("SELF_HEAL_HP") }),
            (19, AbilitySource { condition:"ON_ENEMY_ATTACK".into(), effect_level:8,
                ..ability("SELF_EVADE") }),
            (20, AbilitySource { condition:"ON_FRIEND_PINCH".into(), effect_level:8,
                ..ability("COVER_FRIEND") }),
            (21, AbilitySource { condition:"ON_ATTACK".into(), effect_level:8,
                ..ability("IGNORE_ENEMY_DEF") }),
            (22, AbilitySource { condition:"ON_SELF_HP_FULL".into(), effect_level:8,
                ..ability("SELF_BUFF_NORMAL_ATTACK_DAMAGE") }),
            (23, AbilitySource { condition:"ON_ATTACK".into(), effect_level:8,
                ..ability("PRIORITIZE_PINCH_ENEMY") }),
            (24, AbilitySource { condition:"ON_ATTACK".into(), effect_level:8,
                ..ability("IGNORE_ENEMY_TAUNT") }),
            (25, AbilitySource { condition:"ON_INCOMING_DAMAGE".into(), effect_level:5,
                ..ability("SELF_TAKE_ALL_DAMAGE") }),
            (26, AbilitySource { condition:"ON_SELF_KO".into(), effect_level:8,
                ..ability("FRIEND_HEAL_HP") }),
            (27, AbilitySource { condition:"ON_SELF_KO".into(), effect_level:4,
                ..ability("ALL_FRIEND_BUFF_DEF") }),
            (28, AbilitySource { condition:"ON_ENEMY_ATTACK".into(), effect_level:5,
                ..ability("SELF_COUNTER") }),
            (29, AbilitySource { condition:"ON_ALLY_ATTACK".into(), effect_level:5,
                ..ability("FOLLOW_UP_ATTACK") }),
            (30, AbilitySource { condition:"ON_ENEMY_ATTACK".into(), effect_level:5,
                ..ability("SELF_EVADE_COUNTER") }),
            (31, AbilitySource { condition:"ON_ATTACK".into(), effect_level:5,
                ..ability("ENEMY_INFLICT_POISON") }),
            (32, AbilitySource { condition:"ON_STATUS_INFLICT_ATTEMPT".into(), effect_level:5,
                ..ability("SELF_RESIST_BLIND") }),
            (33, AbilitySource {condition:"ALWAYS".into(),effect_level:2,..ability("SELF_BUFF_FLAT_SKILL_DAMAGE")}),
        ].into(),
        quest_enemies: [(23, [("9".to_owned(), serde_json::from_value(json!({
            "attribute":0,"hp":0.5,"attack":1,"defense":1,"speed":1,"skill1":0,"skill2":0,"gold":0,"objecttype":0,"animationeffect":0
        })).unwrap())].into())].into(),
        rewards: [("23".to_owned(), serde_json::from_value(json!([{"item_id":2,"count":10}])).unwrap())].into(),
        skills: reorsg_client::assets::master_source::parse_published_csv(concat!(
            "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
            "1,,,SELF_BUFF_ATK,,1,0,0,42\n",
            "2,,,FRIEND_MOST_DAMAGED_HEAL_HP,,1,0,0,42\n",
            "4,,,ENEMY_STATUS_BLIND,,0,0,5,42\n",
            "6,,,FLAT_RND_3,,1,0,0,42\n",
            "7,,,SELF_BUFF_NEXT_DAMAGE,,3,0,0,42\n",
            "8,,,SELF_COUNTER,,0,0,0,42\n",
            "9,,,SELF_TAUNT,,0,0,0,42\n",
            "10,,,FOLLOW_UP_FRIEND_ATTACK,,0,0,0,42\n"
        )).unwrap().into_iter().map(|skill| (skill.id,skill)).collect(),
        ..Default::default()
    };
    let usage = |id| {
        json!({
            "ability_id":id,"activation_count":2,"activated_this_turn":false,"ally_ko_stack_count":0
        })
    };
    let state = |hp, skill_id, skill_gauge, ability_states| {
        json!({
            "hp":hp,"speed_base":1,"speed_current":1,"skill_gauge":skill_gauge,
            "individual_turn_count":0,"remaining_wait_seconds":"00000000",
            "remaining_wait_max_seconds":"00000000","order_score":"00000000","act_time_enabled":true,
            "buff_debuff_state":0,"buff_debuff_effect":{"attack_buff":"00000000","attack_debuff":"00000000",
                "defense_buff":"00000000","defense_debuff":"00000000"},
            "status_abnormalities":[],"skill_state":{"skill_id":skill_id,"activation_count":0},
            "uf_skill_state":{"skill_id":0,"activation_count":0},"ability_states":ability_states,"skill_temporary_effects":[],"skill_reaction_used_effects":[],"skill_next_attack_damage":[],"skill_special_effects":[]
        })
    };
    let snapshot = json!({
        "quest_id":23,"resume_wave_index":1,
        "party_revision":7,
        "party_snapshot":{"formation_id":7,"members":[{"character_id":1009,"position_no":3,"ability_ids":[15,12],"follower_character_ids":[0,0]}]},
        "ally_states":[{"character_instance_id":1,"character_id":1009,"formation_slot_id":3,"state":state("42c80000",1,100,json!([usage(15),usage(12)]))}],
        "enemy_states":[{"character_instance_id":2,"enemy_id":9,"formation_slot_id":4,"occupied_slots":[4,5],"state":state("3f000000",0,0,json!([]))}]
    });
    assert!(validate_saved_party(&snapshot, &sources).is_ok());
    let mut aggregate = snapshot.clone();
    aggregate["party_snapshot"]["members"][0]["ability_ids"] = json!([25, 12]);
    aggregate["ally_states"][0]["state"]["ability_states"] = json!([usage(25), usage(12)]);
    assert!(validate_saved_party(&aggregate, &sources).is_ok());
    aggregate["party_snapshot"]["members"][0]["ability_ids"] = json!([25, 20]);
    aggregate["ally_states"][0]["state"]["ability_states"] = json!([usage(25), usage(20)]);
    assert!(validate_saved_party(&aggregate, &sources).is_err());
    for (path, invalid) in [
        ("/party_revision", json!(0)),
        ("/party_snapshot/members/0/ability_ids", json!([15, 99])),
        ("/ally_states/0/formation_slot_id", json!(2)),
        (
            "/ally_states/0/state/ability_states",
            json!([usage(12), usage(15)]),
        ),
        (
            "/ally_states/0/state/ability_states/0/activation_count",
            json!(-1),
        ),
    ] {
        let mut changed = snapshot.clone();
        *changed.pointer_mut(path).unwrap() = invalid;
        assert!(validate_saved_party(&changed, &sources).is_err(), "{path}");
    }
    assert!(validate_saved_stats(&snapshot, &sources).is_ok());
    let roster =
        reorsg_client::quest::checkpoint::restore_roster(&snapshot, &sources, 11, 22).unwrap();
    assert_eq!(roster.allies[0].battle.actor.owner_player_id, 11);
    assert_eq!(roster.allies[0].battle.skill_gauge, 100);
    assert_eq!(roster.enemies[0].instance_id, 2);
    assert_eq!(roster.enemies[0].occupied_slots, [4, 5]);
    assert_eq!(roster.enemies[0].battle.actor.hp.current_hp, 0.5);
    let mut follower_source = sources.characters[&1009].clone();
    follower_source.id = 1008;
    sources.characters.insert(1008, follower_source);
    let mut follower_snapshot = snapshot.clone();
    follower_snapshot["party_snapshot"]["members"][0]["follower_character_ids"] = json!([1008, 0]);
    follower_snapshot["ally_states"][0]["state"]["hp"] =
        json!(format!("{:08x}", 110.0_f32.to_bits()));
    let follower_roster =
        reorsg_client::quest::checkpoint::restore_roster(&follower_snapshot, &sources, 11, 22)
            .unwrap();
    assert_eq!(follower_roster.allies[0].battle.actor.hp.max_hp, 110.0);
    assert_eq!(follower_roster.allies[0].battle.actor.hp.current_hp, 110.0);
    assert_eq!(follower_roster.allies[0].battle.actor.attack, 1.1);
    sources.characters.remove(&1008);
    let mut zero_skill_snapshot = snapshot.clone();
    let zero_skill_state = &mut zero_skill_snapshot["ally_states"][0]["state"];
    zero_skill_state["skill_state"] = json!({"skill_id":0, "activation_count":0});
    zero_skill_state["skill_gauge"] = json!(0);
    let loadout = &mut sources.characters.get_mut(&1009).unwrap().loadout;
    loadout.skill = 0;
    let hash_independent_roster =
        reorsg_client::quest::checkpoint::restore_roster(&zero_skill_snapshot, &sources, 11, 22)
            .unwrap();
    let battle = &hash_independent_roster.allies[0].battle;
    assert_eq!(battle.skill_gauge, 0);
    assert_eq!(battle.actor.skill_state.skill_id, 0);
    assert!(battle.actor.uf_skill_state.is_none());
    for (field, invalid) in [
        ("/skill_gauge", json!(1)),
        ("/skill_state/activation_count", json!(1)),
        ("/uf_skill_state", Value::Null),
        ("/uf_skill_state/activation_count", json!(1)),
        (
            "/uf_skill_state",
            json!({"skill_id":1, "activation_count":0}),
        ),
    ] {
        let mut invalid_snapshot = zero_skill_snapshot.clone();
        *invalid_snapshot["ally_states"][0]["state"]
            .pointer_mut(field)
            .unwrap() = invalid;
        assert!(
            reorsg_client::quest::checkpoint::restore_roster(&invalid_snapshot, &sources, 11, 22)
                .is_err()
        );
    }
    sources.characters.get_mut(&1009).unwrap().loadout.skill = 1;
    let temporary_hp = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "77,,,SELF_BUFF_MAX_HP,,2,0,0,42\n"
    )).unwrap().pop().unwrap();
    sources.skills.insert(77, temporary_hp);
    sources.characters.get_mut(&1009).unwrap().loadout.skill = 77;
    let mut boosted_snapshot = snapshot.clone();
    let state = &mut boosted_snapshot["ally_states"][0]["state"];
    state["hp"] = json!("42f00000"); // 120 HP is above the base maximum of 100.
    state["skill_state"]["skill_id"] = json!(77);
    state["skill_special_effects"] = json!([
        {"source_skill_id":77, "code":"SELF_BUFF_MAX_HP", "remaining_turns":17}
    ]);
    let boosted_roster =
        reorsg_client::quest::checkpoint::restore_roster(&boosted_snapshot, &sources, 11, 22)
            .unwrap();
    assert_eq!(boosted_roster.allies[0].battle.actor.hp.current_hp, 120.0);
    assert_eq!(boosted_roster.allies[0].battle.actor.hp.max_hp, 130.0);
    boosted_snapshot["ally_states"][0]["state"]["skill_special_effects"] = json!([]);
    assert!(
        reorsg_client::quest::checkpoint::restore_roster(&boosted_snapshot, &sources, 11, 22)
            .is_err()
    );
    sources.characters.get_mut(&1009).unwrap().loadout.skill = 1;
    let mut resumable = snapshot.clone();
    let hash = "a".repeat(64);
    let wave_fields = json!({
        "schema_version":5, "quest_run_id":1, "quest_initial_seed":"1", "prng_state":"42",
        "formation_fingerprint_sha256":hash, "wave_definition_fingerprint_sha256":hash,
        "quest_definition_fingerprint_sha256":hash,
        "calculation_master_fingerprints":{"character":hash,"skill":hash,"ability":hash,
            "offline_item":hash},
        "display_metadata_fingerprints":{"character_quest_display":"","skill_quest_display":""},
        "last_ally_attacker_character_id":0, "current_turn":0, "ally_hit_combo":0,
        "opening_abilities_applied":true,"action_queue":[],"skill_queue":[],"reserved_actions":[],
        "quest_auto_mode":"manual","quest_speed_multiplier":1,"play_time_enabled":true,
        "enemy_registration_remaining_seconds":"3fc00000",
        "panel_slots":(0..5).map(|index| json!({"index":index,"effect":""})).collect::<Vec<_>>(),
        "wave_plans":[{"wave_index":1,"enemies":[{"character_instance_id":2,
            "enemy_id":9,"formation_slot_id":4,"occupied_slots":[4,5],
            "drop":{"3":{"probability":1,"count":2},"10":{"probability":1,"count":4294967296u64}},
            "bosstype":0,"source_candidate_index":0}]}],
        "drop_slot_count":0,"drop_results":[],"drop_evaluated_enemies":[]
    });
    resumable
        .as_object_mut()
        .unwrap()
        .extend(wave_fields.as_object().unwrap().clone());
    let definition = r#"{"clear_rewards":[],"enemy_status":{"9":{"attribute":0,"hp":100,"attack":1,"defense":1,"speed":1,"skill1":0,"skill2":0,"gold":0,"objecttype":0,"animationeffect":0}},"wave1":{"placement":{"mode":"fixed","slots":{"4":{"id":9,"bosstype":0,"multi":[5],"drop":{"3":{"probability":1,"count":2},"10":{"probability":1,"count":4294967296}}}}}}}"#;
    let party = serde_json::from_value(resumable["party_snapshot"].clone()).unwrap();
    use reorsg_client::quest::checkpoint::{AutoMode, InitialWaveInput, prepare_initial_wave};
    let mut first = prepare_initial_wave(
        InitialWaveInput {
            quest_id: 23,
            run_id: 1,
            seed: 42,
            auto_mode: AutoMode::Manual,
            speed: 1,
            party: &party,
            party_revision: 7,
            quest: definition,
            fingerprints: resumable.clone(),
        },
        &sources,
        |roster, _| {
            let actor = &roster.allies[0].battle.actor;
            assert_eq!(actor.hp.current_hp, 100.0);
            assert_eq!(actor.buff_debuff_effect.attack_buff, 0.025);
            assert_eq!(actor.ability_states[1].activation_count, 1);
            roster.enemies[0].battle.actor.hp.current_hp = 0.0;
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(first.drops.drop_results.len(), 1);
    assert!(first.awaiting_checkpoint());
    let first_checkpoint = first.encode_next_checkpoint(&hash).unwrap();
    assert!(
        first
            .matches_committed_checkpoint(&first_checkpoint)
            .is_err()
    );
    first
        .confirm_next_checkpoint(&hash, &first_checkpoint)
        .unwrap();
    assert!(!first.awaiting_checkpoint());
    assert!(
        first
            .matches_committed_checkpoint(&first_checkpoint)
            .is_ok()
    );
    let mut changed: serde_json::Value = serde_json::from_str(&first_checkpoint).unwrap();
    changed["resume_wave_index"] = json!(2);
    assert!(
        first
            .matches_committed_checkpoint(&changed.to_string())
            .is_err()
    );
    {
        use reorsg_client::quest::checkpoint::{WaveEndDecision, WaveEndReadiness};
        let ready = || WaveEndReadiness {
            turn_update_pending: false,
            reactions_pending: false,
            action_idle: true,
            effects_idle: true,
            living_units_idle: true,
        };
        assert!(first.final_rewards(&sources, false).is_err());
        assert_eq!(
            first.evaluate_wave_end(ready()).unwrap(),
            WaveEndDecision::BeginPreparation
        );
        assert_eq!(
            first.evaluate_wave_end(ready()).unwrap(),
            WaveEndDecision::QuestClear
        );
        assert!(first.final_rewards(&sources, false).is_err());
        first.retire_remaining_objects().unwrap();
        let settled = first.final_rewards(&sources, false).unwrap();
        let repeat = first.final_rewards(&sources, true).unwrap();
        assert_eq!(repeat["rewards"]["gold_breakdown"]["fixed"], 0);
        assert_eq!(repeat["rewards"]["drops"], settled["rewards"]["drops"]);
        assert_eq!(
            repeat["rewards"]["episode_pt_by_character_id"],
            settled["rewards"]["episode_pt_by_character_id"]
        );
        assert_eq!(settled["quest_run_id"], 1);
        assert_eq!(settled["quest_id"], 23);
        assert_eq!(
            settled["rewards"]["gold_reward"],
            json!({"item_id":2,"count":10})
        );
        assert_eq!(
            settled["rewards"]["drops"],
            json!([{"item_id":10,"count":4294967296u64}])
        );
        assert_eq!(
            settled["rewards"]["episode_pt_by_character_id"],
            json!({"1009":100})
        );
        use reorsg_client::quest::storage::apply;
        let rewards = &settled["rewards"];
        let state = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{},"next_run_id":2,"applied_runs":[],"results":{},
            "offline_balance_revision":0,"episode_pt_by_character_id":{},
            "balances":{"1":0,"2":0,"3":0,"4":0}});
        let finalized = apply(
            state,
            "finalize",
            &json!([
                settled["quest_run_id"],
                settled["quest_id"],
                rewards["fixed_rewards"],
                rewards["drops"],
                rewards["episode_pt_by_character_id"],
                rewards["gold_reward"],
                rewards["gold_breakdown"]
            ]),
        )
        .unwrap();
        assert_eq!(finalized["answer"]["reward_applied"], false);
        let recovered = apply(finalized["state"].clone(), "pendingReward", &json!([])).unwrap();
        assert_eq!(
            recovered["answer"]["result"]["gold_breakdown"],
            rewards["gold_breakdown"]
        );
        assert_eq!(finalized["state"]["balances"]["2"], 0);
        let received = apply(finalized["state"].clone(), "receive", &json!([1])).unwrap();
        assert_eq!(
            received["answer"]["gold_breakdown"],
            rewards["gold_breakdown"]
        );
        assert_eq!(
            received["state"]["balances"],
            json!({"1":0,"2":10,"3":0,"4":0,"10":4294967296u64})
        );
        assert_eq!(
            received["state"]["episode_pt_by_character_id"],
            json!({"1009":100})
        );
        assert_eq!(
            apply(received["state"].clone(), "receive", &json!([1])).unwrap(),
            received
        );
        let acknowledged = apply(received["state"].clone(), "acknowledge", &json!([1])).unwrap();
        assert_eq!(
            acknowledged["state"]["results"]["1"]["reward_receipt_acknowledged"],
            true
        );
    }
    resumable["ally_states"][0]["state"]["remaining_wait_seconds"] = json!("3f800000");
    resumable["ally_states"][0]["state"]["remaining_wait_max_seconds"] = json!("3f800000");
    resumable["panel_slots"][0]["effect"] = json!("normal_attack_damage_2_0");
    let mut gauge_snapshot = resumable.clone();
    gauge_snapshot["panel_slots"][0]["effect"] = json!("skill_gauge_up");
    gauge_snapshot["ally_states"][0]["state"]["skill_gauge"] = json!(80);
    let mut gauge_wave = reorsg_client::quest::checkpoint::restore_wave(
        &gauge_snapshot,
        definition,
        &sources,
        11,
        22,
    )
    .unwrap();
    gauge_wave.advance_wait(1.0).unwrap();
    assert_eq!(gauge_wave.register_normal_action(Some(1)).unwrap(), Some(1));
    assert_eq!(gauge_wave.roster.allies[0].battle.skill_gauge, 80);
    let action = gauge_wave.take_normal_action().unwrap().unwrap();
    assert_eq!(action.panel, game_logic::quest::Panel::SkillGaugeUp);
    assert_eq!(gauge_wave.roster.allies[0].battle.skill_gauge, 100);
    use reorsg_client::quest::checkpoint::{ManualAction, RegisteredAction};
    gauge_wave.roster.allies[0]
        .battle
        .actor
        .skill_state
        .skill_id = 6;
    gauge_wave.advance_wait(10.0).unwrap();
    let before_selection = gauge_wave.controls.random.state();
    assert!(matches!(
        gauge_wave.select_action(Some(ManualAction::Skill { instance_id: 1 }), &sources).unwrap(),
        Some(RegisteredAction::Skill(skill)) if skill.skill_id == 6
    ));
    assert_eq!(gauge_wave.controls.random.state(), before_selection);
    assert!(gauge_wave.queues.normal().is_empty());
    let battle_view = gauge_wave.battle_view();
    assert_eq!(battle_view["allies"][0]["skill_gauge_max"], 100);
    assert_eq!(
        battle_view["skill_actions"][0],
        json!({"instance_id":1,"skill_id":6,"uf":false})
    );
    assert_eq!(battle_view["ally_hit_combo"], 0);
    assert_eq!(
        gauge_wave.select_action(None, &sources).unwrap(),
        Some(RegisteredAction::Normal(2))
    );
    let mut enemy_wave = reorsg_client::quest::checkpoint::restore_wave(
        &gauge_snapshot,
        definition,
        &sources,
        11,
        22,
    )
    .unwrap();
    let enemy = &mut enemy_wave.roster.enemies[0].battle;
    enemy.actor.skill_state.skill_id = 6;
    enemy.actor.uf_skill_state = Some(game_logic::model::SkillBattleState {
        skill_id: 4,
        activation_count: 0,
    });
    enemy.skill_gauge = 150;
    enemy_wave.advance_wait(1.5).unwrap();
    assert_eq!(enemy_wave.register_normal_action(None).unwrap(), Some(2));
    let enemy_action = enemy_wave.take_normal_action().unwrap().unwrap();
    assert_eq!(enemy_wave.roster.enemies[0].battle.skill_gauge, 200);
    let seed = enemy_wave.controls.random.state();
    let choice = enemy_wave
        .select_enemy_action_skill(&enemy_action, &sources)
        .unwrap()
        .unwrap();
    assert_eq!((choice.skill_id, choice.uf), (4, true));
    enemy_wave.roster.enemies[0].battle.skill_gauge = 150;
    let choice = enemy_wave
        .select_enemy_action_skill(&enemy_action, &sources)
        .unwrap()
        .unwrap();
    assert_eq!((choice.skill_id, choice.uf), (6, false));
    assert_eq!(enemy_wave.controls.random.state(), seed);
    assert!(enemy_wave.queues.skills().is_empty());
    let replacement = enemy_wave
        .execute_enemy_action_skill(&enemy_action, &sources)
        .unwrap()
        .unwrap();
    assert_eq!(replacement.reservation, choice);
    assert_eq!(replacement.hits.len(), 3);
    let confirmed_hits = serde_json::to_value(&replacement.hits).unwrap();
    assert_eq!(confirmed_hits[0]["timing"]["timingGate"], 1);
    assert_eq!(confirmed_hits[0]["timing"]["sideFlag"], true);
    assert_eq!(confirmed_hits[0]["timing"]["gx"], 0);
    assert_eq!(confirmed_hits[0]["timing"]["gy"], 2);
    assert_eq!(confirmed_hits[2]["timing"]["recordIndex"], 2);
    assert!(replacement.hits[0].knocked_out);
    assert!(
        replacement.hits[1..]
            .iter()
            .all(|hit| hit.hp_loss == 0.0 && !hit.knocked_out)
    );
    let enemy = &enemy_wave.roster.enemies[0].battle;
    assert_eq!(enemy.skill_gauge, 50);
    assert_eq!(enemy.actor.skill_state.activation_count, 1);
    assert!(
        enemy_wave
            .execute_enemy_action_skill(&enemy_action, &sources)
            .unwrap()
            .is_none()
    );
    assert!(enemy_wave.normal_target_cells(&enemy_action, None).is_err());
    assert!(
        enemy_wave
            .complete_normal_action(enemy_action)
            .unwrap()
            .is_empty()
    );
    assert!(gauge_wave.take_normal_action().unwrap().is_none());
    assert_eq!(gauge_wave.roster.allies[0].battle.skill_gauge, 100);
    assert!(gauge_wave.begin_action_step(&sources).unwrap().is_none());
    assert!(
        gauge_wave
            .complete_normal_action(action)
            .unwrap()
            .is_empty()
    );
    let panels_before_skill = *gauge_wave.queues.panels();
    let target_hp = &mut gauge_wave.roster.enemies[0].battle.actor.hp;
    target_hp.current_hp = 10_000.0;
    target_hp.max_hp = 10_000.0;
    use reorsg_client::quest::checkpoint::ActionStep;
    assert!(matches!(
        gauge_wave.begin_action_step(&sources).unwrap(),
        Some(ActionStep::AllySkill(result)) if result.reservation.skill_id == 6
    ));
    assert_eq!(*gauge_wave.queues.panels(), panels_before_skill);
    assert_eq!(
        gauge_wave.queues.normal().front().map(|(actor, _)| *actor),
        Some(2)
    );
    let mut restored =
        reorsg_client::quest::checkpoint::restore_wave(&resumable, definition, &sources, 11, 22)
            .unwrap();
    assert_eq!(restored.controls.random.state(), 42);
    assert_eq!(restored.queues.enemy_registration_remaining(), 1.5);
    assert!(restored.queues.normal().is_empty());
    assert!(restored.queues.skills().is_empty());
    assert_eq!(
        restored.plans[0].enemies[0].identity.character_instance_id,
        restored.roster.enemies[0].instance_id
    );
    assert!(restored.drops.drop_results.is_empty());
    use reorsg_client::assets::{master_source::AdditionalEffect, skill_code::Stats};
    let side = game_logic::quest::queue::Side::Ally;
    let skill = &sources.skills[&1].quest_main_component(0.0).unwrap();
    let heal = AdditionalEffect::HealSelf { max_hp_rate: 0.25 };
    assert!(restored.can_activate_skill(1, side, skill, |id| id == 1, &[]));
    assert!(!restored.can_activate_skill(
        1,
        side,
        skill,
        |id| id == 2,
        std::slice::from_ref(&heal)
    ));
    restored.roster.allies[0].battle.actor.hp.current_hp = 40.0;
    assert!(restored.can_activate_skill(1, side, skill, |_| false, std::slice::from_ref(&heal)));
    assert!(!restored.can_activate_skill(
        1,
        side,
        skill,
        |_| false,
        &[AdditionalEffect::DoubleDamagePerHit { probability: 0.5 }]
    ));
    assert_eq!(restored.controls.random.state(), 42);
    let recovery = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "2,,,FRIEND_MOST_DAMAGED_HEAL_HP,,1,0,0,42\n"
    )).unwrap()[0].quest_main_component(0.0).unwrap();
    assert_eq!(
        restored
            .apply_primary_recovery(1, side, &recovery, 1.0)
            .unwrap(),
        [1]
    );
    assert_eq!(restored.roster.allies[0].battle.actor.hp.current_hp, 50.0);
    assert_eq!(restored.controls.random.state(), 42);
    restored
        .apply_post_skill_effect(
            1,
            side,
            &AdditionalEffect::HealSelf { max_hp_rate: 0.25 },
            1.2,
        )
        .unwrap();
    assert_eq!(restored.roster.allies[0].battle.actor.hp.current_hp, 80.0);
    restored
        .apply_post_skill_effect(
            1,
            side,
            &AdditionalEffect::SelfBuff {
                stat: Stats::Attack,
                magnitude: 0.5,
            },
            1.0,
        )
        .unwrap();
    assert_eq!(
        restored.roster.allies[0]
            .battle
            .actor
            .buff_debuff_effect
            .attack_buff,
        0.5
    );
    restored
        .apply_post_skill_effect(
            2,
            game_logic::quest::queue::Side::Enemy,
            &AdditionalEffect::CancelEnemyBuff,
            1.0,
        )
        .unwrap();
    assert_eq!(
        restored.roster.allies[0].battle.actor.buff_debuff_state,
        game_logic::model::BuffDebuffState::None
    );
    assert_eq!(
        restored.apply_primary_stat(1, side, skill, 2.0).unwrap(),
        [1]
    );
    assert_eq!(
        restored.roster.allies[0]
            .battle
            .actor
            .buff_debuff_effect
            .attack_buff,
        0.30
    );
    assert_eq!(
        restored.roster.enemies[0]
            .battle
            .actor
            .buff_debuff_effect
            .attack_buff,
        0.0
    );
    restored.controls.play_time_enabled = false;
    assert_eq!(
        restored
            .effective_stats(
                1,
                reorsg_client::quest::runtime::queue::Side::Ally,
                &sources
            )
            .unwrap(),
        (1.3, 1.0)
    );
    assert_eq!(
        restored
            .effective_stats(
                2,
                reorsg_client::quest::runtime::queue::Side::Enemy,
                &sources
            )
            .unwrap(),
        (1.0, 1.0)
    );
    restored.advance_wait(0.25).unwrap();
    assert_eq!(restored.queues.enemy_registration_remaining(), 1.5);
    assert_eq!(restored.roster.allies[0].battle.timing.remaining, 1.0);
    restored.controls.play_time_enabled = true;
    restored.controls.speed_multiplier = 2;
    restored.advance_wait(0.25).unwrap();
    assert_eq!(restored.queues.enemy_registration_remaining(), 1.0);
    assert_eq!(
        restored
            .controls
            .enemy_registration_remaining_seconds
            .value(),
        1.0
    );
    assert_eq!(restored.roster.allies[0].battle.timing.remaining, 0.5);
    assert_eq!(restored.controls.random.state(), 42);
    assert_eq!(restored.register_normal_action(Some(1)).unwrap(), None);
    restored.advance_wait(0.25).unwrap();
    assert_eq!(restored.register_normal_action(None).unwrap(), None);
    assert_eq!(restored.register_normal_action(Some(1)).unwrap(), Some(1));
    assert!(!restored.roster.allies[0].battle.timing.enabled);
    assert_eq!(restored.register_normal_action(Some(1)).unwrap(), None);
    restored.advance_wait(0.25).unwrap();
    assert_eq!(restored.register_normal_action(None).unwrap(), Some(2));
    assert!(!restored.roster.enemies[0].battle.timing.enabled);
    assert_eq!(
        restored
            .queues
            .normal()
            .iter()
            .map(|(id, _)| *id)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    let state = &mut restored.roster.allies[0].battle.actor.ability_states[0];
    state.activated_this_turn = true;
    let previous_count = state.activation_count;
    restored.roster.allies[0]
        .battle
        .skill_reaction_used_effects
        .insert(game_logic::model::AbilityEffectID::Counter);
    let action = restored.take_normal_action().unwrap().unwrap();
    assert!(
        restored.roster.allies[0]
            .battle
            .skill_reaction_used_effects
            .is_empty()
    );
    let state = &mut restored.roster.allies[0].battle.actor.ability_states[0];
    assert!(!state.activated_this_turn);
    assert_eq!(state.activation_count, previous_count);
    state.activated_this_turn = true;
    assert_eq!(action.instance_id, 1);
    assert_eq!(action.panel, game_logic::quest::Panel::DamageDouble);
    let attack = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "6,,,RND_2_5,,1,0,0,42\n"
    )).unwrap()[0].quest_attack_component(0.0).unwrap();
    let mut expected_skill_random = restored.controls.random.clone();
    let original_random = expected_skill_random.clone();
    let candidates = [2, 5, 3, 4, 3, 4, 3, 4, 3, 4];
    let hit_count = candidates[expected_skill_random.next_bounded(10) as usize];
    let mut targets = restored
        .prepare_attack_skill_targets(1, side, &attack)
        .unwrap();
    for _ in 0..hit_count {
        let expected_slot = 4 + expected_skill_random.next_bounded(2) as u8;
        let target = targets.next_target(&mut restored.controls.random).unwrap();
        assert_eq!(
            (target.position.value(), target.instance_id),
            (expected_slot, 2)
        );
        assert_eq!(
            restored.controls.random.next_bounded(10000),
            expected_skill_random.next_bounded(10000)
        );
    }
    assert!(targets.next_target(&mut restored.controls.random).is_none());
    assert_eq!(
        restored.controls.random.state(),
        expected_skill_random.state()
    );
    restored.controls.random = original_random.clone();
    let ramp = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "7,,,RND_2_5_RAMP,,1,0,0,42\n"
    )).unwrap()[0].quest_attack_component(0.0).unwrap();
    let mut expected = original_random.clone();
    let repeats = candidates[expected.next_bounded(10) as usize];
    let slot = 4 + expected.next_bounded(2) as u8;
    let mut targets = restored
        .prepare_attack_skill_targets(1, side, &ramp)
        .unwrap();
    for _ in 0..repeats {
        let hit = targets.next_target(&mut restored.controls.random).unwrap();
        assert_eq!((hit.position.value(), hit.instance_id), (slot, 2));
    }
    assert!(targets.next_target(&mut restored.controls.random).is_none());
    assert_eq!(restored.controls.random.state(), expected.state());
    restored.controls.random = original_random;
    assert_eq!(restored.battle_view()["active_normal_instance_id"], 1);
    let pending_random = restored.controls.random.state();
    assert!(restored.take_normal_action().unwrap().is_none());
    assert!(restored.roster.allies[0].battle.actor.ability_states[0].activated_this_turn);
    assert_eq!(restored.controls.random.state(), pending_random);
    assert_eq!(restored.queues.normal().len(), 1);
    assert_ne!(restored.controls.random.state(), 42);
    assert!(
        restored
            .apply_normal_hit(&action, 99, NormalHitModifiers::default(), &sources)
            .is_err()
    );
    let fully_reduced_hit = || NormalHitModifiers {
        reduction: 1.0,
        ..Default::default()
    };
    restored.roster.enemies[0].battle.actor.ability_states.push(
        game_logic::model::AbilityBattleState {
            ability_id: 19,
            ..Default::default()
        },
    );
    let mut expected_evasion = restored.controls.random.clone();
    assert!(expected_evasion.probability(1.0));
    let evade = restored
        .apply_normal_hit(&action, 2, fully_reduced_hit(), &sources)
        .unwrap();
    assert!(evade.evaded);
    assert_eq!((evade.hp_loss, evade.options), (0.0, 256 | 0x06));
    assert_eq!(restored.controls.random.state(), expected_evasion.state());
    assert_eq!(
        restored.roster.enemies[0]
            .battle
            .actor
            .ability_states
            .pop()
            .unwrap()
            .activation_count,
        1
    );
    let blind = game_logic::model::StatusAbnormalityID::Blindness;
    let attacker = &mut restored.roster.allies[0].battle.actor;
    assert!(game_logic::quest::status::apply(attacker, blind));
    let miss_seed = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| !seed.clone().probability(0.5))
        .unwrap();
    restored.controls.random = miss_seed.clone();
    let mut expected_miss = miss_seed;
    assert!(!expected_miss.probability(0.5));
    let miss = restored
        .apply_normal_hit(&action, 2, fully_reduced_hit(), &sources)
        .unwrap();
    assert!(miss.missed);
    assert_eq!((miss.hp_loss, miss.options), (0.0, 0));
    assert_eq!(restored.controls.random.state(), expected_miss.state());
    restored.roster.allies[0]
        .battle
        .actor
        .status_abnormalities
        .retain(|entry| entry.status_id != blind);
    restored.roster.allies[0].battle.actor.ability_states.push(
        game_logic::model::AbilityBattleState {
            ability_id: 31,
            ..Default::default()
        },
    );
    restored.controls.random = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| seed.clone().probability(0.625))
        .unwrap();
    let first = restored
        .apply_normal_hit(&action, 2, fully_reduced_hit(), &sources)
        .unwrap();
    let second = restored
        .apply_normal_hit(&action, 2, fully_reduced_hit(), &sources)
        .unwrap();
    assert_eq!((first.hp_loss, second.hp_loss), (0.0, 0.0));
    assert_eq!((first.options, second.options), (32 | 64 | 8, 32 | 8));
    assert_eq!(
        first.status_applied,
        Some(game_logic::model::StatusAbnormalityID::Poison as u32)
    );
    assert_eq!(second.status_applied, None);
    assert_eq!(
        restored.roster.allies[0]
            .battle
            .actor
            .ability_states
            .pop()
            .unwrap()
            .activation_count,
        1
    );
    restored.roster.enemies[0]
        .battle
        .actor
        .status_abnormalities
        .retain(|state| state.status_id != game_logic::model::StatusAbnormalityID::Poison);
    let original_hp = restored.roster.allies[0].battle.actor.hp.clone();
    restored.roster.allies[0].battle.actor.hp = game_logic::model::HitPoints {
        max_hp: 1000.0,
        current_hp: 1000.0,
    };
    restored.roster.enemies[0].battle.actor.ability_states.push(
        game_logic::model::AbilityBattleState {
            ability_id: 28,
            ..Default::default()
        },
    );
    let counter_effect = game_logic::model::AbilityEffectID::Counter;
    restored.roster.enemies[0].battle.temporary_skills.push(
        reorsg_client::quest::checkpoint::SavedTemporarySkill {
            source_skill_id: 8,
            ability_effect_id: counter_effect as u32,
            remaining_turns: 10,
        },
    );
    let counter_seed = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| {
            let mut trial = seed.clone();
            let missed = !trial.probability(0.5);
            trial.next_bounded(10_000);
            missed
        })
        .unwrap();
    assert!(game_logic::quest::status::apply(
        &mut restored.roster.allies[0].battle.actor,
        blind
    ));
    restored.controls.random = counter_seed.clone();
    let mut expected_counter = counter_seed;
    assert!(!expected_counter.probability(0.5));
    expected_counter.next_bounded(10_000);
    let expected_counter_damage =
        game_logic::damage::secondary(1.0, 1.0, 1.0, 0.0, &mut expected_counter).unwrap();
    let missed = restored
        .apply_normal_hit(&action, 2, fully_reduced_hit(), &sources)
        .unwrap();
    assert!(missed.missed);
    let counter = missed.counter.unwrap();
    assert_eq!((counter.attacker_instance, counter.target_instance), (2, 1));
    assert_eq!(counter.damage, expected_counter_damage.trunc());
    assert_eq!(counter.remaining_hp, 1000.0 - expected_counter_damage);
    assert_eq!(
        restored.roster.allies[0].battle.actor.hp.current_hp,
        1000.0 - expected_counter_damage
    );
    assert!(
        restored
            .resolve_normal_counter(&action, 2, &sources)
            .unwrap()
            .is_none()
    );
    assert_eq!(restored.controls.random.state(), expected_counter.state());
    assert!(
        restored.roster.enemies[0]
            .battle
            .skill_reaction_used_effects
            .contains(&counter_effect)
    );
    restored.roster.enemies[0].battle.temporary_skills.clear();
    restored.roster.allies[0].battle.actor.hp = original_hp;
    restored.roster.allies[0]
        .battle
        .actor
        .status_abnormalities
        .retain(|entry| entry.status_id != blind);
    restored.roster.enemies[0].battle.actor.ability_states.pop();
    let status = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "4,,,ENEMY_STATUS_BLIND,,0,0,5,42\n"
    )).unwrap()[0].quest_main_component(0.0).unwrap();
    let mut expected = restored.controls.random.clone();
    let expected_targets = if expected.probability(0.99) {
        vec![2]
    } else {
        vec![]
    };
    assert_eq!(
        restored
            .apply_primary_status(1, side, &status, |_, _, _| false)
            .unwrap(),
        expected_targets
    );
    assert_eq!(restored.controls.random.state(), expected.state());
    game_logic::quest::status::apply(
        &mut restored.roster.enemies[0].battle.actor,
        game_logic::model::StatusAbnormalityID::Blindness,
    );
    assert!(
        restored
            .apply_primary_status(1, side, &status, |_, _, _| panic!(
                "duplicate status must not roll"
            ))
            .unwrap()
            .is_empty()
    );
    assert_eq!(restored.controls.random.state(), expected.state());
    restored.roster.enemies[0].battle.actor.hp.current_hp = 0.0;
    let before_end = restored.controls.random.state();
    assert!(restored.complete_normal_action(action).unwrap().is_empty());
    assert_eq!(restored.controls.random.state(), before_end);
    assert!(restored.battle_view()["active_normal_instance_id"].is_null());
    assert!(restored.take_normal_action().unwrap().is_none());
    assert!(restored.queues.normal().is_empty());
    assert_eq!(restored.controls.panels, *restored.queues.panels());
    let before_revive = restored.controls.random.state();
    assert!(
        restored
            .revive_target(2, game_logic::quest::queue::Side::Enemy, 0.05)
            .unwrap()
    );
    assert_eq!(restored.roster.enemies[0].battle.actor.hp.current_hp, 0.5);
    assert!(
        restored.roster.enemies[0]
            .battle
            .actor
            .status_abnormalities
            .is_empty()
    );
    assert!(restored.roster.enemies[0].battle.timing.enabled);
    assert_ne!(restored.controls.random.state(), before_revive);
    let after_revive = restored.controls.random.state();
    assert!(
        !restored
            .revive_target(2, game_logic::quest::queue::Side::Enemy, 0.05)
            .unwrap()
    );
    assert_eq!(restored.controls.random.state(), after_revive);
    let ally = &mut restored.roster.allies[0].battle;
    ally.actor.uf_skill_state = Some(game_logic::model::SkillBattleState {
        skill_id: 2,
        activation_count: 0,
    });
    ally.skill_gauge = 200;
    let reservation = restored
        .reserve_castable_ally_skill(1, &sources)
        .unwrap()
        .unwrap();
    assert_eq!((reservation.skill_id, reservation.uf), (2, true));
    assert_eq!(restored.roster.allies[0].battle.skill_gauge, 200);
    restored.roster.allies[0].battle.skill_gauge = 150;
    let previous_hp = restored.roster.allies[0].battle.actor.hp.current_hp;
    let cast = restored
        .execute_queued_ally_skill(&sources)
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(&cast.support_updates).unwrap(),
        json!([{"instance_id":1,"previous_hp":previous_hp,"hp":90.0,"statuses":[]}])
    );
    assert_eq!((cast.reservation, cast.targets), (reservation, vec![1]));
    assert_eq!(restored.roster.allies[0].battle.skill_gauge, 0);
    assert_eq!(
        restored.roster.allies[0]
            .battle
            .actor
            .uf_skill_state
            .as_ref()
            .unwrap()
            .activation_count,
        1
    );
    assert_eq!(restored.roster.allies[0].battle.actor.hp.current_hp, 90.0);
    let previous_skill = std::mem::replace(
        &mut restored.roster.allies[0].battle.actor.skill_state,
        game_logic::model::SkillBattleState {
            skill_id: 4,
            activation_count: 0,
        },
    );
    restored.roster.allies[0].battle.skill_gauge = 100;
    let target = &mut restored.roster.enemies[0].battle.actor;
    let previous_statuses = std::mem::take(&mut target.status_abnormalities);
    target
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 32,
            ..Default::default()
        });
    let seed = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| {
            let mut trial = seed.clone();
            trial.probability(0.99) && trial.probability(0.625)
        })
        .unwrap();
    restored.controls.random = seed.clone();
    let mut expected = seed;
    assert!(expected.probability(0.99));
    let status_reservation = restored
        .reserve_castable_ally_skill(1, &sources)
        .unwrap()
        .unwrap();
    assert_eq!(status_reservation.skill_id, 4);
    assert_eq!(
        restored
            .execute_queued_ally_skill(&sources)
            .unwrap()
            .map(|cast| (cast.reservation, cast.targets)),
        Some((status_reservation, vec![2]))
    );
    assert_eq!(restored.controls.random.state(), expected.state());
    let target = &mut restored.roster.enemies[0].battle.actor;
    assert!(
        target
            .status_abnormalities
            .iter()
            .any(|state| state.status_id == blind)
    );
    assert_eq!(target.ability_states.pop().unwrap().activation_count, 0);
    target.status_abnormalities = previous_statuses;
    restored.roster.allies[0].battle.actor.skill_state = previous_skill;
    assert!(
        restored
            .execute_ally_support_skill(
                reservation,
                &recovery,
                &[],
                1.0,
                |_, _, _| false,
                |_| false
            )
            .is_err()
    );
    restored.roster.enemies[0].battle.actor.hp.current_hp = 0.01;
    restored.roster.enemies[0]
        .battle
        .actor
        .status_abnormalities
        .push(game_logic::model::StatusAbnormalityState {
            status_id: game_logic::model::StatusAbnormalityID::Poison,
            elapsed_turns: 3,
            poison_cycle_turns: 2,
            poison_strength_permille: 100,
        });
    let before_forced = restored.controls.random.state();
    assert!(restored.begin_forced_turn().unwrap().is_none());
    assert_eq!(restored.controls.random.state(), before_forced);
    for attack in [0, 1] {
        let mut quest: Value = serde_json::from_str(definition).unwrap();
        quest["enemy_status"]["9"]["attack"] = json!(attack);
        let mut wave = reorsg_client::quest::checkpoint::restore_wave(
            &resumable,
            &quest.to_string(),
            &sources,
            11,
            22,
        )
        .unwrap();
        for placed in &mut wave.roster.allies {
            placed.battle.actor.status_abnormalities.push(
                game_logic::model::StatusAbnormalityState {
                    status_id: game_logic::model::StatusAbnormalityID::Coma,
                    elapsed_turns: 0,
                    poison_cycle_turns: 0,
                    poison_strength_permille: 0,
                },
            );
        }
        assert_eq!(wave.begin_forced_turn().unwrap().is_some(), attack == 0);
    }
    for placed in restored
        .roster
        .allies
        .iter_mut()
        .chain(&mut restored.roster.enemies)
    {
        placed
            .battle
            .actor
            .status_abnormalities
            .push(game_logic::model::StatusAbnormalityState {
                status_id: game_logic::model::StatusAbnormalityID::Coma,
                elapsed_turns: 0,
                poison_cycle_turns: 0,
                poison_strength_permille: 0,
            });
    }
    let ally = &mut restored.roster.allies[0].battle.actor;
    let previous_hp = std::mem::replace(&mut ally.hp.current_hp, 60.0);
    let previous_ability = std::mem::replace(
        &mut ally.ability_states[0],
        game_logic::model::AbilityBattleState {
            ability_id: 18,
            activated_this_turn: true,
            ..Default::default()
        },
    );
    let turn_before_reactions = restored.battle_view()["current_turn"].as_u64().unwrap();
    let Some(ActionStep::ForcedTurn(mut reactions)) = restored.begin_action_step(&sources).unwrap()
    else {
        panic!("the all-coma turn must start without a normal action");
    };
    assert_eq!(
        restored.battle_view()["current_turn"],
        turn_before_reactions
    );
    assert_eq!(restored.controls.random.state(), before_forced);
    assert_eq!(restored.roster.allies[0].battle.actor.hp.current_hp, 60.0);
    let before_pending = restored.controls.random.state();
    assert_eq!(restored.battle_view()["turn_reactions_pending"], true);
    assert!(restored.take_normal_action().unwrap().is_none());
    assert!(restored.begin_turn_update(None).is_err());
    assert!(restored.begin_forced_turn().unwrap().is_none());
    assert_eq!(restored.controls.random.state(), before_pending);
    for placed in restored
        .roster
        .allies
        .iter_mut()
        .chain(&mut restored.roster.enemies)
    {
        placed
            .battle
            .actor
            .status_abnormalities
            .retain(|state| state.status_id != game_logic::model::StatusAbnormalityID::Coma);
    }
    let tick = reactions
        .iter_mut()
        .find(|reaction| reaction.instance_id == 2)
        .unwrap();
    let mut holder = reorsg_client::quest::checkpoint::restore_roster(&snapshot, &sources, 11, 22)
        .unwrap()
        .enemies
        .pop()
        .unwrap();
    holder.instance_id = 90;
    holder
        .battle
        .actor
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 17,
            ..Default::default()
        });
    restored.roster.enemies.push(holder);
    let poison = restored.resolve_turn_poison(tick, false).unwrap().unwrap();
    assert!(poison.knocked_out);
    assert_eq!(poison.damage, 0.01);
    let record = poison.battle_record();
    assert_eq!(record["attacker_instance"], Value::Null);
    assert_eq!(record["target_instance"], 2);
    assert_eq!(record["options"], 2);
    assert_eq!(record["status_mask"], 0x00800000);
    assert_eq!(record["display_damage"], 0.0);
    assert_eq!(record["remaining_hp"], record["hp"]);
    assert_eq!(record["hp"], 0.0);
    assert_eq!(
        restored.roster.enemies[1].battle.actor.ability_states[0].ally_ko_stack_count,
        1
    );
    assert_eq!(
        restored
            .effective_stats(
                90,
                reorsg_client::quest::runtime::queue::Side::Enemy,
                &sources
            )
            .unwrap(),
        (1.1, 1.0)
    );
    restored.roster.enemies.pop();
    assert_eq!(
        restored
            .drops
            .drop_results
            .iter()
            .map(|drop| (drop.item_id, drop.count))
            .collect::<Vec<_>>(),
        [(3, 2)]
    );
    assert!(restored.resolve_turn_poison(tick, false).unwrap().is_none());
    let ally = &mut restored.roster.allies[0].battle.actor;
    assert_eq!(ally.hp.current_hp, 80.0);
    assert_eq!(ally.ability_states[0].activation_count, 1);
    ally.hp.current_hp = previous_hp;
    ally.ability_states[0] = previous_ability;
    assert_eq!(
        restored.battle_view()["turn_heals"],
        json!([{
            "source_instance_id":1, "target_instance_id":1, "ability_id":18, "hp_gain":20.0, "hp":80.0
        }])
    );
    assert_eq!(restored.battle_view()["turn_reactions_pending"], false);
    assert_eq!(
        restored.battle_view()["current_turn"],
        turn_before_reactions + 1
    );
    assert_eq!(restored.drops.drop_evaluated_enemies.len(), 1);
    let mut downed = restored.roster.enemies.pop().unwrap();
    downed.battle.actor.hp.current_hp = 0.0;
    restored.roster.allies.push(downed);
    let revival = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "3,,,FRIEND_ONE_REVIVE,,1,0,0,42\n"
    )).unwrap()[0].quest_main_component(0.0).unwrap();
    let after_recovery = restored.controls.random.state();
    assert_eq!(
        restored
            .apply_primary_revival(1, side, &revival, 1.0, |_| false)
            .unwrap(),
        None
    );
    assert_eq!(restored.controls.random.state(), after_recovery);
    assert_eq!(
        restored
            .apply_primary_revival(1, side, &revival, 1.0, |id| id == 2)
            .unwrap(),
        Some(2)
    );
    assert_eq!(restored.roster.allies[1].battle.actor.hp.current_hp, 0.5);
    let special = reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "1,,,SELF_COUNTER,,0,0,0,42\n",
        "2,,,SELF_BUFF_NEXT_DAMAGE,,3,0,0,42\n"
    )).unwrap();
    let rng = restored.controls.random.state();
    assert!(
        restored
            .apply_primary_special(1, side, &special[0], 1.0)
            .unwrap()
    );
    assert!(
        !restored
            .apply_primary_special(1, side, &special[0], 1.0)
            .unwrap()
    );
    assert!(
        restored
            .apply_primary_special(1, side, &special[1], 0.5)
            .unwrap()
    );
    assert!(
        !restored
            .apply_primary_special(1, side, &special[1], 1.5)
            .unwrap()
    );
    let actor = &restored.roster.allies[0].battle;
    assert_eq!(actor.temporary_skills[0].remaining_turns, 10);
    assert_eq!(actor.next_normal_attack[0].damage_multiplier.value(), 1.35);
    assert_eq!(restored.controls.random.state(), rng);
    restored.roster.allies[0]
        .battle
        .actor
        .status_abnormalities
        .push(game_logic::model::StatusAbnormalityState {
            status_id: game_logic::model::StatusAbnormalityID::Poison,
            elapsed_turns: 12,
            poison_cycle_turns: 11,
            poison_strength_permille: 100,
        });
    let released = restored.begin_turn_update(None).unwrap();
    assert_eq!(released.len(), 1);
    assert_eq!(released[0].released_statuses, vec![0]);
    assert!(!released[0].woke);
    assert_eq!(released[0].poison_damage, 0.0);
    assert_eq!(restored.battle_view()["turn_reactions_pending"], false);
    assert_eq!(
        restored.roster.allies[0].battle.temporary_skills[0].remaining_turns,
        10
    );
    assert!(restored.begin_turn_update(Some(1)).unwrap().is_empty());
    let actor = &restored.roster.allies[0].battle;
    assert_eq!(actor.individual_turn_count, 3);
    assert_eq!(actor.temporary_skills[0].remaining_turns, 9);
    let ally = &mut restored.roster.allies[0].battle;
    ally.actor.hp.current_hp = 5.0;
    ally.actor
        .status_abnormalities
        .push(game_logic::model::StatusAbnormalityState {
            status_id: game_logic::model::StatusAbnormalityID::Poison,
            elapsed_turns: 3,
            poison_cycle_turns: 2,
            poison_strength_permille: 100,
        });
    let mut pending = restored.begin_turn_update(None).unwrap();
    let damage = restored
        .resolve_turn_poison(&mut pending[0], false)
        .unwrap()
        .unwrap();
    assert_eq!(damage.instance_id, 1);
    assert_eq!(damage.damage, 5.0);
    assert!(damage.knocked_out);
    assert!(
        restored
            .resolve_turn_poison(&mut pending[0], false)
            .unwrap()
            .is_none()
    );
    use reorsg_client::quest::checkpoint::{WaveEndDecision, WaveEndReadiness};
    let readiness = |pending| WaveEndReadiness {
        turn_update_pending: false,
        reactions_pending: pending,
        action_idle: true,
        effects_idle: true,
        living_units_idle: true,
    };
    assert_eq!(
        restored.evaluate_wave_end(readiness(true)).unwrap(),
        WaveEndDecision::Wait
    );
    assert_eq!(
        restored.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::BeginPreparation
    );
    assert!(restored.register_normal_action(None).unwrap().is_none());
    let ending_view = restored.battle_view();
    let ending_registration = restored.queues.enemy_registration_remaining();
    restored.advance_wait(10.0).unwrap();
    assert_eq!(restored.battle_view(), ending_view);
    assert_eq!(
        restored.queues.enemy_registration_remaining(),
        ending_registration
    );
    assert_eq!(
        restored.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::QuestClear
    );
    assert_eq!(
        restored.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::Wait
    );
    let mut defeated =
        reorsg_client::quest::checkpoint::restore_wave(&resumable, definition, &sources, 11, 22)
            .unwrap();
    for target in defeated
        .roster
        .allies
        .iter_mut()
        .chain(&mut defeated.roster.enemies)
    {
        target
            .battle
            .actor
            .status_abnormalities
            .push(game_logic::model::StatusAbnormalityState {
                status_id: game_logic::model::StatusAbnormalityID::Poison,
                elapsed_turns: 3,
                poison_cycle_turns: 2,
                poison_strength_permille: 100,
            });
    }
    let turn_before = defeated.battle_view()["current_turn"].as_u64().unwrap();
    for target in defeated
        .roster
        .allies
        .iter_mut()
        .chain(&mut defeated.roster.enemies)
    {
        target
            .battle
            .actor
            .status_abnormalities
            .push(game_logic::model::StatusAbnormalityState {
                status_id: game_logic::model::StatusAbnormalityID::Coma,
                elapsed_turns: 24,
                poison_cycle_turns: 0,
                poison_strength_permille: 0,
            });
    }
    defeated.roster.enemies[0].battle.actor.hp.current_hp = 0.01;
    defeated.controls.random = (0..100)
        .map(game_logic::pseudorandom::Random::new)
        .find(|random| {
            let mut trial = random.clone();
            trial.next_bounded(100) < 50 && trial.next_bounded(100) < 50
        })
        .unwrap();
    let mut pending = defeated.begin_turn_update(None).unwrap();
    assert_eq!(
        pending
            .iter()
            .map(|reaction| reaction.instance_id)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    assert!(pending.iter().all(|reaction| reaction.woke));
    assert!(defeated.resolve_turn_wake(&mut pending[0]).is_err());
    assert!(
        defeated
            .resolve_turn_poison(&mut pending[1], false)
            .is_err()
    );
    assert_eq!(
        defeated.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::Wait
    );
    defeated
        .resolve_turn_poison(&mut pending[0], false)
        .unwrap()
        .unwrap();
    assert_eq!(defeated.battle_view()["current_turn"], turn_before);
    defeated
        .resolve_turn_poison(&mut pending[1], false)
        .unwrap()
        .unwrap();
    assert_eq!(defeated.battle_view()["current_turn"], turn_before);
    let mut expected_random = defeated.controls.random.clone();
    let ally = &defeated.roster.allies[0].battle;
    assert!(ally.actor.hp.current_hp > 0.0);
    assert_eq!(defeated.roster.enemies[0].battle.actor.hp.current_hp, 0.0);
    let expected_wait = game_logic::quest::order::rewait(
        ally.timing.speed_current,
        1,
        ally.actor.attack,
        &mut expected_random,
    )
    .unwrap();
    assert!(defeated.resolve_turn_wake(&mut pending[0]).unwrap());
    assert_eq!(
        defeated.roster.allies[0].battle.timing.remaining,
        expected_wait
    );
    assert!(!defeated.resolve_turn_wake(&mut pending[1]).unwrap());
    assert_eq!(defeated.controls.random.state(), expected_random.state());
    assert_eq!(defeated.battle_view()["current_turn"], turn_before + 1);
    let mut defeated =
        reorsg_client::quest::checkpoint::restore_wave(&resumable, definition, &sources, 11, 22)
            .unwrap();
    defeated.roster.allies[0].battle.actor.hp.current_hp = 0.0;
    assert_eq!(
        defeated.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::BeginPreparation
    );
    assert_eq!(
        defeated
            .evaluate_wave_end(WaveEndReadiness {
                effects_idle: false,
                ..readiness(false)
            })
            .unwrap(),
        WaveEndDecision::Wait
    );
    assert_eq!(
        defeated.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::Defeat
    );
    let mut revived =
        reorsg_client::quest::checkpoint::restore_wave(&resumable, definition, &sources, 11, 22)
            .unwrap();
    revived.roster.enemies[0].battle.actor.hp.current_hp = 0.0;
    assert_eq!(
        revived.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::BeginPreparation
    );
    revived.roster.enemies[0].battle.actor.hp.current_hp = 1.0;
    let wait = revived.roster.allies[0].battle.timing.remaining;
    let random = revived.controls.random.state();
    assert_eq!(
        revived
            .evaluate_wave_end(WaveEndReadiness {
                effects_idle: false,
                ..readiness(false)
            })
            .unwrap(),
        WaveEndDecision::Wait
    );
    revived.advance_wait(120.0).unwrap();
    assert_eq!(revived.roster.allies[0].battle.timing.remaining, wait);
    assert_eq!(
        revived.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::ResumeBattle
    );
    assert_eq!(revived.controls.random.state(), random);
    let rich_definition = definition.replace(r#""objecttype":0"#, r#""objecttype":1"#);
    let mut rich = reorsg_client::quest::checkpoint::restore_wave(
        &resumable,
        &rich_definition,
        &sources,
        11,
        22,
    )
    .unwrap();
    assert!(rich.retire_remaining_objects().is_err());
    assert_eq!(
        rich.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::BeginPreparation
    );
    assert_eq!(
        rich.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::QuestClear
    );
    assert!(rich.retire_for_clear(false).is_err());
    assert!(!rich.is_retired(2));
    assert_eq!(rich.retire_for_clear(true).unwrap(), [2]);
    assert!(rich.retire_for_clear(true).unwrap().is_empty());
    assert!(rich.is_retired(2));
    assert!(
        !rich
            .revive_target(2, game_logic::quest::queue::Side::Enemy, 0.5)
            .unwrap()
    );
    assert!(rich.drops.drop_results.is_empty());
    assert!(rich.drops.drop_evaluated_enemies.is_empty());
    assert_eq!(rich.controls.random.state(), 42);
    let mut next_plan = resumable["wave_plans"][0].clone();
    next_plan["wave_index"] = json!(2);
    next_plan["enemies"][0]["character_instance_id"] = json!(3);
    resumable["wave_plans"]
        .as_array_mut()
        .unwrap()
        .push(next_plan);
    let mut two_waves: Value = serde_json::from_str(&rich_definition).unwrap();
    two_waves["wave2"] = two_waves["wave1"].clone();
    let mut transition = reorsg_client::quest::checkpoint::restore_wave(
        &resumable,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    assert_eq!(
        transition.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::BeginPreparation
    );
    assert_eq!(
        transition.evaluate_wave_end(readiness(false)).unwrap(),
        WaveEndDecision::NextWave
    );
    assert!(transition.prepare_next_wave(&sources).is_err());
    assert!(transition.retire_for_clear(true).is_err());
    transition.retire_for_clear(false).unwrap();
    let ally = &mut transition.roster.allies[0].battle;
    ally.actor.hp.current_hp = 37.0;
    ally.actor
        .status_abnormalities
        .push(game_logic::model::StatusAbnormalityState {
            status_id: game_logic::model::StatusAbnormalityID::Poison,
            elapsed_turns: 7,
            poison_cycle_turns: 5,
            poison_strength_permille: 100,
        });
    let individual_turn = ally.individual_turn_count;
    let rng = transition.controls.random.clone();
    transition.prepare_next_wave(&sources).unwrap();
    assert_eq!(transition.wave_index, 2);
    assert_eq!(transition.battle_view()["current_turn"], 0);
    assert_eq!(transition.battle_view()["turn_heals"], json!([]));
    assert_eq!(transition.roster.enemies[0].instance_id, 3);
    assert_eq!(
        transition.roster.enemies[0].battle.actor.owner_player_id,
        22
    );
    assert_eq!(transition.roster.allies[0].battle.timing.remaining, 1.0);
    let ally = &transition.roster.allies[0].battle;
    assert_eq!(ally.actor.hp.current_hp, 37.0);
    assert_eq!(ally.individual_turn_count, individual_turn);
    assert_eq!(
        ally.actor
            .status_abnormalities
            .last()
            .unwrap()
            .poison_cycle_turns,
        5
    );
    let mut expected = rng;
    expected.next_bounded(4);
    assert_eq!(transition.controls.random.state(), expected.state());
    assert_eq!(transition.register_normal_action(None).unwrap(), None);
    assert_eq!(transition.battle_view()["accepts_input"], false);
    assert!(transition.set_battle_speed(2).is_err());
    let wave_hash = "b".repeat(64);
    let checkpoint = transition.encode_next_checkpoint(&wave_hash).unwrap();
    let saved: Value = serde_json::from_str(&checkpoint).unwrap();
    assert_eq!(saved["resume_wave_index"], 2);
    assert_eq!(saved["enemy_states"][0]["character_instance_id"], 3);
    let round_trip = reorsg_client::quest::checkpoint::restore_wave(
        &saved,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    let mut attack_wave = reorsg_client::quest::checkpoint::restore_wave(
        &saved,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    attack_wave.roster.allies[0]
        .battle
        .actor
        .skill_state
        .skill_id = 6;
    attack_wave.roster.allies[0].battle.skill_gauge = 100;
    let attack_reservation = attack_wave
        .reserve_castable_ally_skill(1, &sources)
        .unwrap()
        .unwrap();
    let cast = attack_wave
        .execute_queued_ally_skill(&sources)
        .unwrap()
        .unwrap();
    assert_eq!(cast.reservation, attack_reservation);
    let hits = cast.hits;
    let battle = &mut attack_wave.roster.allies[0].battle;
    battle.actor.skill_state = game_logic::model::SkillBattleState {
        skill_id: 7,
        activation_count: 0,
    };
    battle.skill_gauge = 100;
    let before_charge = attack_wave.controls.random.state();
    let charge = attack_wave
        .reserve_castable_ally_skill(1, &sources)
        .unwrap()
        .unwrap();
    let charged = attack_wave
        .execute_queued_ally_skill(&sources)
        .unwrap()
        .unwrap();
    assert_eq!((charged.reservation, charged.targets), (charge, vec![1]));
    let battle = &mut attack_wave.roster.allies[0].battle;
    assert_eq!(battle.next_normal_attack[0].damage_multiplier.value(), 1.7);
    assert_eq!(battle.skill_gauge, 0);
    battle.skill_gauge = 100;
    assert!(
        attack_wave
            .reserve_castable_ally_skill(1, &sources)
            .unwrap()
            .is_none()
    );
    assert_eq!(attack_wave.controls.random.state(), before_charge);
    assert_eq!(
        hits.iter()
            .map(|hit| (
                hit.target_instance,
                hit.damage,
                hit.hp_loss,
                hit.knocked_out,
                hit.options
            ))
            .collect::<Vec<_>>(),
        [
            (3, 1500.0, 0.5, true, 0),
            (3, 1500.0, 0.0, false, 0),
            (3, 1500.0, 0.0, false, 0)
        ]
    );
    for (index, hit) in hits.iter().enumerate() {
        let timing = serde_json::to_value(&hit.timing).unwrap();
        assert_eq!(timing["recordIndex"], index);
        assert_eq!(timing["hitGroupIndex"], index);
        assert_eq!(timing["repeatCount"], 3);
    }
    assert!(
        attack_wave
            .execute_ally_attack_skill(attack_reservation, &sources.skills[&6], 1.0, &sources)
            .is_err()
    );
    sources.skills.extend(reorsg_client::assets::master_source::parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "78,,,RND_2_5_RAMP,,1,0,0,42\n"
    )).unwrap().into_iter().map(|skill| (skill.id, skill)));
    let mut ramp_wave = reorsg_client::quest::checkpoint::restore_wave(
        &saved,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    for enemy in &mut ramp_wave.roster.enemies {
        enemy.battle.actor.hp.current_hp = 0.5;
    }
    ramp_wave.roster.allies[0].battle.actor.skill_state.skill_id = 78;
    ramp_wave.roster.allies[0].battle.skill_gauge = 100;
    assert!(
        ramp_wave
            .reserve_castable_ally_skill(1, &sources)
            .unwrap()
            .is_some()
    );
    let cast = ramp_wave
        .execute_queued_ally_skill(&sources)
        .unwrap()
        .unwrap();
    assert_eq!(cast.hits.len(), 1);
    assert!(cast.hits[0].knocked_out);
    assert_eq!(
        serde_json::to_value(&cast.hits[0].timing).unwrap()["repeatCount"],
        1
    );
    let mut boosted_wave = reorsg_client::quest::checkpoint::restore_wave(
        &saved,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    let boosted = &mut boosted_wave.roster.allies[0].battle;
    boosted.actor.skill_state.skill_id = 6;
    boosted.skill_gauge = 100;
    boosted
        .actor
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 33,
            ..Default::default()
        });
    boosted_wave
        .reserve_castable_ally_skill(1, &sources)
        .unwrap()
        .unwrap();
    let cast = boosted_wave
        .execute_queued_ally_skill(&sources)
        .unwrap()
        .unwrap();
    assert_eq!(
        cast.hits.iter().map(|hit| hit.damage).collect::<Vec<_>>(),
        [3000.0; 3]
    );
    let activated = boosted_wave.roster.allies[0]
        .battle
        .actor
        .ability_states
        .last()
        .unwrap();
    assert_eq!(
        (activated.activation_count, activated.activated_this_turn),
        (1, true)
    );
    assert_eq!(boosted_wave.controls.random.state(), before_charge);
    let mut evasion_wave = reorsg_client::quest::checkpoint::restore_wave(
        &saved,
        &two_waves.to_string(),
        &sources,
        11,
        22,
    )
    .unwrap();
    evasion_wave.advance_wait(1.5).unwrap();
    assert_eq!(evasion_wave.register_normal_action(None).unwrap(), Some(3));
    let evasion_action = evasion_wave.take_normal_action().unwrap().unwrap();
    let holder = &mut evasion_wave.roster.allies[0].battle.actor;
    holder.ability_states[0] = game_logic::model::AbilityBattleState {
        ability_id: 30,
        ..Default::default()
    };
    let hp_before_evade = holder.hp.current_hp;
    evasion_wave.controls.random = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| seed.clone().probability(0.625))
        .unwrap();
    let evaded = evasion_wave
        .apply_normal_hit(&evasion_action, 1, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert!(evaded.evaded);
    assert_eq!(evaded.options, 256 | 0x06);
    assert!(evaded.counter.unwrap().knocked_out);
    assert_eq!(
        evasion_wave.roster.allies[0].battle.actor.hp.current_hp,
        hp_before_evade
    );
    assert!(
        evasion_wave
            .complete_normal_action(evasion_action)
            .unwrap()
            .is_empty()
    );
    let knockout_sources = reorsg_client::assets::ability_source::parse(
        "ID,Name,Description,Effect,Condition,EffectLevel,Attribute\n75,KO Counter,,SELF_COUNTER,ON_SELF_KO,5,\n",
    ).unwrap();
    sources.abilities.extend(knockout_sources);
    let mut reacted = false;
    for seed in 0..20 {
        let mut attempt = reorsg_client::quest::checkpoint::restore_wave(
            &saved,
            &two_waves.to_string(),
            &sources,
            11,
            22,
        )
        .unwrap();
        attempt.advance_wait(1.5).unwrap();
        assert_eq!(attempt.register_normal_action(None).unwrap(), Some(3));
        let knockout_action = attempt.take_normal_action().unwrap().unwrap();
        let holder = &mut attempt.roster.allies[0].battle.actor;
        holder.hp.current_hp = 1.0;
        holder.ability_states[0] = game_logic::model::AbilityBattleState {
            ability_id: 75,
            ..Default::default()
        };
        attempt.controls.random = game_logic::pseudorandom::Random::from_state(seed);
        let hit = attempt
            .apply_normal_hit(&knockout_action, 1, NormalHitModifiers::default(), &sources)
            .unwrap();
        assert!(hit.knocked_out);
        if let Some(counter) = hit.counter {
            assert_eq!((counter.attacker_instance, counter.target_instance), (1, 3));
            let actor = &attempt.roster.allies[0].battle.actor;
            assert_eq!(actor.hp.current_hp, 0.0);
            assert_eq!(actor.ability_states[0].activation_count, 1);
            reacted = true;
            break;
        }
    }
    assert!(reacted);
    assert_eq!(
        round_trip.controls.random.state(),
        transition.controls.random.state()
    );
    assert!(
        transition
            .confirm_next_checkpoint(&wave_hash, "{}")
            .is_err()
    );
    transition
        .confirm_next_checkpoint(&wave_hash, &checkpoint)
        .unwrap();
    assert_eq!(transition.battle_view()["accepts_input"], true);
    transition.set_battle_auto(true).unwrap();
    assert_eq!(transition.battle_view()["auto_mode"], "auto");
    transition.advance_wait(0.25).unwrap();
    assert_eq!(transition.roster.allies[0].battle.timing.remaining, 0.75);
    transition.advance_wait(0.75).unwrap();
    transition.advance_wait(0.5).unwrap();
    assert_eq!(transition.register_normal_action(None).unwrap(), Some(3));
    let enemy_action = transition.take_normal_action().unwrap().unwrap();
    let mut cover_wave = round_trip;
    cover_wave.advance_wait(1.5).unwrap();
    assert_eq!(cover_wave.register_normal_action(None).unwrap(), Some(3));
    let cover_action = cover_wave.take_normal_action().unwrap().unwrap();
    let mut protector =
        reorsg_client::quest::checkpoint::restore_roster(&snapshot, &sources, 11, 22)
            .unwrap()
            .allies
            .pop()
            .unwrap();
    protector.instance_id = 90;
    protector.formation_slot = 2;
    protector.occupied_slots = vec![2];
    protector.battle.actor.ability_states[0] = game_logic::model::AbilityBattleState {
        ability_id: 20,
        ..Default::default()
    };
    cover_wave.roster.allies.push(protector);
    cover_wave.roster.allies[1]
        .battle
        .actor
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 26,
            ..Default::default()
        });
    cover_wave.roster.allies[0].battle.actor.hp.current_hp = 25.0;
    cover_wave.roster.enemies[0].battle.actor.attack = 1000.0;
    cover_wave.roster.allies[1].battle.actor.defense = 3000.0;
    let mut expected_cover = cover_wave.controls.random.clone();
    assert!(expected_cover.probability(1.0));
    for _ in 0..2 {
        assert_eq!(
            cover_wave
                .resolve_normal_cover(&cover_action, &[(3, 1), (2, 90)], &sources)
                .unwrap(),
            Some(90)
        );
        assert_eq!(cover_wave.controls.random.state(), expected_cover.state());
    }
    assert_eq!(
        cover_wave.roster.allies[1].battle.actor.ability_states[0].activation_count,
        1
    );
    cover_wave.roster.allies[0].battle.actor.defense = 300.0;
    cover_wave.roster.allies[1].battle.actor.ability_states[1] =
        game_logic::model::AbilityBattleState {
            ability_id: 25,
            ..Default::default()
        };
    cover_wave.roster.enemies[0].battle.actor.ability_states = [24, 23, 21, 22]
        .into_iter()
        .map(|ability_id| game_logic::model::AbilityBattleState {
            ability_id,
            ..Default::default()
        })
        .collect();
    let mut expected_modifiers = cover_wave.controls.random.clone();
    assert!(expected_modifiers.probability(1.0));
    assert!(expected_modifiers.probability(1.0));
    assert!(expected_modifiers.probability(1.0));
    assert!(expected_modifiers.probability(1.0));
    cover_wave
        .prepare_normal_targets(&cover_action, None, &sources)
        .unwrap();
    assert_eq!(
        cover_wave.controls.random.state(),
        expected_modifiers.state()
    );
    let covered_input = game_logic::damage::Normal {
        attack: 1000.0,
        defense: 0.0,
        hp_bonus: 0.0,
        multipliers: [1.2, 1.0, 1.0, 1.0, 1.0, 1.0],
        tray: match cover_action.panel {
            game_logic::quest::Panel::DamageOneAndHalf => 1.5,
            game_logic::quest::Panel::DamageDouble => 2.0,
            _ => 1.0,
        },
        reduction: 0.0,
    };
    let mut follower =
        reorsg_client::quest::checkpoint::restore_roster(&snapshot, &sources, 11, 22)
            .unwrap()
            .enemies
            .pop()
            .unwrap();
    follower.instance_id = 91;
    follower
        .battle
        .actor
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 29,
            ..Default::default()
        });
    let pursuit_effect = game_logic::model::AbilityEffectID::Pursuit;
    follower
        .battle
        .temporary_skills
        .push(reorsg_client::quest::checkpoint::SavedTemporarySkill {
            source_skill_id: 10,
            ability_effect_id: pursuit_effect as u32,
            remaining_turns: 10,
        });
    cover_wave.roster.enemies.push(follower);
    let seed = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| {
            let mut trial = seed.clone();
            game_logic::damage::normal(covered_input, &mut trial).unwrap();
            trial.probability(0.625)
        })
        .unwrap();
    cover_wave.controls.random = seed.clone();
    let expected_hit = game_logic::damage::normal(covered_input, &mut seed.clone())
        .unwrap()
        .trunc();
    assert!(
        cover_wave
            .complete_normal_action(cover_action.clone())
            .is_err()
    );
    let first_cover_hit = cover_wave
        .apply_prepared_normal_hit(&cover_action, 0, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert!(
        cover_wave
            .apply_prepared_normal_hit(&cover_action, 0, NormalHitModifiers::default(), &sources)
            .is_err()
    );
    let second_cover_hit = cover_wave
        .apply_prepared_normal_hit(&cover_action, 1, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert_eq!(
        (
            first_cover_hit.original_target_instance,
            first_cover_hit.target_instance
        ),
        (1, 90)
    );
    assert_eq!(first_cover_hit.damage, expected_hit);
    let pursuit = first_cover_hit.pursuit.unwrap();
    assert_eq!(pursuit.remaining_hp, 0.0);
    assert!(!pursuit.knocked_out);
    assert_eq!(
        (
            pursuit.attacker_instance,
            pursuit.target_instance,
            pursuit.hp_loss
        ),
        (91, 90, 0.0)
    );
    assert!(second_cover_hit.pursuit.is_none());
    let follower = &cover_wave.roster.enemies.last().unwrap().battle;
    assert!(
        follower
            .skill_reaction_used_effects
            .contains(&pursuit_effect)
    );
    assert_eq!(
        follower
            .actor
            .ability_states
            .last()
            .unwrap()
            .activation_count,
        0
    );
    assert!(!first_cover_hit.knocked_out);
    assert_eq!(second_cover_hit.hp_loss, 0.0);
    assert_eq!(cover_wave.roster.allies[0].battle.actor.hp.current_hp, 25.0);
    assert_eq!(cover_wave.roster.allies[1].battle.actor.hp.current_hp, 0.0);
    cover_wave.roster.allies[1]
        .battle
        .actor
        .ability_states
        .push(game_logic::model::AbilityBattleState {
            ability_id: 27,
            ..Default::default()
        });
    cover_wave.controls.random = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| {
            let mut trial = seed.clone();
            trial.probability(1.0) && trial.probability(0.5)
        })
        .unwrap();
    cover_wave.complete_normal_action(cover_action).unwrap();
    assert_eq!(
        cover_wave.roster.allies[0]
            .battle
            .actor
            .buff_debuff_effect
            .defense_buff,
        0.1
    );
    assert_eq!(
        cover_wave.roster.allies[1]
            .battle
            .actor
            .buff_debuff_effect
            .defense_buff,
        0.0
    );
    assert_eq!(cover_wave.roster.allies[0].battle.actor.hp.current_hp, 45.0);
    assert_eq!(cover_wave.battle_view()["action_heals"][0]["hp_gain"], 20.0);
    transition.roster.enemies[0].battle.actor.attack = 1000.0;
    transition.roster.allies[0].battle.actor.defense = 1.0;
    let input = game_logic::damage::Normal {
        attack: 1000.0,
        defense: 1.0,
        hp_bonus: 0.0,
        multipliers: [1.0; 6],
        tray: 1.0,
        reduction: 0.0,
    };
    let mut chosen = (0..100)
        .map(game_logic::pseudorandom::Random::from_state)
        .find(|seed| {
            let mut rng = seed.clone();
            game_logic::damage::normal(input, &mut rng).unwrap();
            rng.probability(0.625)
        })
        .unwrap();
    transition.controls.random = chosen.clone();
    game_logic::damage::normal(input, &mut chosen).unwrap();
    assert!(chosen.probability(0.625));
    transition.roster.allies[0].battle.actor.ability_states[0] =
        game_logic::model::AbilityBattleState {
            ability_id: 16,
            ..Default::default()
        };
    let draw_aggro = game_logic::model::AbilityEffectID::DrawAggro;
    transition.roster.allies[0].battle.temporary_skills.push(
        reorsg_client::quest::checkpoint::SavedTemporarySkill {
            source_skill_id: 9,
            ability_effect_id: draw_aggro as u32,
            remaining_turns: 10,
        },
    );
    let before_taunt = transition.controls.random.clone();
    let mut taunt_random = before_taunt.clone();
    taunt_random.next_bounded(10_000);
    transition
        .prepare_normal_targets(&enemy_action, None, &sources)
        .unwrap();
    assert_eq!(transition.controls.random.state(), taunt_random.state());
    assert!(
        transition.roster.allies[0]
            .battle
            .skill_reaction_used_effects
            .contains(&draw_aggro)
    );
    transition.controls.random = before_taunt;
    let landed = transition
        .apply_normal_hit(&enemy_action, 1, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert!(!landed.knocked_out);
    assert_eq!(transition.roster.allies[0].battle.actor.hp.current_hp, 1.0);
    assert_eq!(
        transition.roster.allies[0].battle.actor.ability_states[0].activation_count,
        1
    );
    assert_eq!(transition.controls.random.state(), chosen.state());
    transition.complete_normal_action(enemy_action).unwrap();
    assert_eq!(transition.register_normal_action(Some(1)).unwrap(), Some(1));
    transition.roster.allies[0].battle.next_normal_attack =
        vec![reorsg_client::quest::checkpoint::SavedNextAttack {
            source_skill_id: 7,
            damage_multiplier: reorsg_client::quest::data::F32Bits::new(2.0).unwrap(),
        }];
    let action = transition.take_normal_action().unwrap().unwrap();
    transition.roster.allies[0].battle.actor.attribute =
        game_logic::model::CharacterAttribute::Slash;
    let boss_slots =
        std::mem::replace(&mut transition.roster.enemies[0].occupied_slots, vec![1, 3]);
    let before_targets = transition.controls.random.state();
    assert_eq!(
        transition.normal_target_cells(&action, None).unwrap(),
        [(3, 3), (1, 3)]
    );
    assert_eq!(transition.controls.random.state(), before_targets);
    transition.roster.enemies[0].occupied_slots = boss_slots;
    transition.roster.allies[0].battle.actor.attack = 1000.0;
    transition.roster.allies[0]
        .battle
        .actor
        .buff_debuff_effect
        .attack_buff = 0.5;
    transition.roster.enemies[0].battle.actor.defense = 300.0;
    let mut expected_random = transition.controls.random.clone();
    let tray = match action.panel {
        reorsg_client::quest::runtime::Panel::DamageOneAndHalf => 1.5,
        reorsg_client::quest::runtime::Panel::DamageDouble => 2.0,
        _ => 1.0,
    };
    let expected =
        (1400.0 * game_logic::damage::multiplier(&mut expected_random).unwrap() * 2.0 * tray)
            .trunc();
    let hit = transition
        .apply_normal_hit(&action, 3, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert!(hit.knocked_out);
    assert_eq!(hit.damage, expected);
    assert_eq!(hit.hp_loss, 0.5);
    assert_eq!(transition.drops.drop_results.len(), 1);
    let mut repeated_random = transition.controls.random.clone();
    // Second ally hit: combo multiplier 1.1, followed by the same ×2 next-attack effect.
    let repeated_damage = (1400.0
        * game_logic::damage::multiplier(&mut repeated_random).unwrap()
        * (1.1 * 2.0)
        * tray)
        .trunc();
    let repeated = transition
        .apply_normal_hit(&action, 3, NormalHitModifiers::default(), &sources)
        .unwrap();
    assert_eq!(repeated.damage, repeated_damage);
    assert_eq!(repeated.hp_loss, 0.0);
    assert!(!repeated.knocked_out);
    assert_eq!(transition.controls.random.state(), repeated_random.state());
    assert_eq!(transition.drops.drop_results.len(), 1);
    assert_eq!(
        transition.roster.allies[0].battle.next_normal_attack.len(),
        1
    );
    transition.complete_normal_action(action).unwrap();
    assert!(
        transition.roster.allies[0]
            .battle
            .next_normal_attack
            .is_empty()
    );
    for (path, invalid) in [
        ("/ally_states/0/state/speed_base", json!(2)),
        (
            "/ally_states/0/state/skill_state/activation_count",
            json!(2),
        ),
        ("/ally_states/0/state/skill_state/skill_id", json!(7)),
        ("/enemy_states/0/state/speed_base", json!(2)),
        ("/ally_states/0/state/skill_gauge", json!(101)),
        ("/ally_states/0/state/hp", json!("42c80001")),
        ("/enemy_states/0/state/skill_gauge", json!(1)),
        ("/enemy_states/0/state/hp", json!("3f000001")),
        ("/enemy_states/0/enemy_id", json!(10)),
        ("/enemy_states/0/state/hp", json!("3f800000")),
    ] {
        let mut changed = snapshot.clone();
        *changed.pointer_mut(path).unwrap() = invalid;
        assert!(validate_saved_stats(&changed, &sources).is_err(), "{path}");
    }
}

#[test]
fn saved_wave_plans_match_fixed_slots_and_original_auto_candidate_indices() {
    use reorsg_client::quest::checkpoint::validate_wave_plans;

    let early_drops = json!({
        "1":{"probability":1.0,"count":1},"2":{"probability":1.0,"count":2},
        "3":{"probability":1.0,"count":3},"4":{"probability":1.0,"count":4}
    });
    let last_drop = json!({"1":{"probability":1.0,"count":4294967296u64}});
    let quest = json!({
        "clear_rewards":[], "enemy_status":{"8":{"attribute":0,"hp":100,"attack":1,"defense":1,"speed":1,"skill1":0,"skill2":0,"gold":0,"objecttype":1,"animationeffect":0},"9":{"attribute":0,"hp":100,"attack":1,"defense":1,"speed":1,"skill1":0,"skill2":0,"gold":0,"objecttype":2,"animationeffect":0}},
        "wave1":{"placement":{"mode":"fixed","slots":{"3":{"id":8,"bosstype":0,"multi":[1],"drop":early_drops}}}},
        "wave2":{"placement":{"mode":"auto","min_count":1,"max_count":1,"candidates":[
            {"id":9,"bosstype":0,"drop":last_drop},{"id":9,"bosstype":1,"drop":last_drop}
        ]}}
    })
    .to_string();
    let initial = reorsg_client::quest::checkpoint::plan_initial_waves(&quest, 42, 2).unwrap();
    let mut expected = game_logic::pseudorandom::Random::new(42);
    expected.next_bounded(1);
    let candidate = expected.next_bounded(2) as usize;
    let slot = expected.next_bounded(9) as u8 + 1;
    let panels: [_; 5] = std::array::from_fn(|_| game_logic::quest::Panel::draw(&mut expected));
    assert_eq!(initial.random.state(), expected.state());
    assert_eq!(initial.panels, panels);
    assert_eq!(
        initial.waves[1].enemies[0].source_candidate_index,
        candidate + 1
    );
    assert_eq!(initial.waves[1].enemies[0].identity.formation_slot_id, slot);
    assert_eq!(initial.waves[1].enemies[0].drop["1"].count, 4294967296);
    let snapshot = json!({
        "quest_id":23,"resume_wave_index":2,"ally_states":[{"character_instance_id":1}],
        "enemy_states":[{"character_instance_id":3,"enemy_id":9,"formation_slot_id":4,"occupied_slots":[4],"state":{"hp":"00000000"}}],
        "wave_plans":[
            {"wave_index":1,"enemies":[{"character_instance_id":2,"enemy_id":8,"formation_slot_id":3,
                "occupied_slots":[1,3],"source_candidate_index":0,"bosstype":0,"drop":early_drops}]},
            {"wave_index":2,"enemies":[{"character_instance_id":3,"enemy_id":9,"formation_slot_id":4,
                "occupied_slots":[4],"source_candidate_index":2,"bosstype":1,"drop":last_drop}]}
        ],
        "drop_evaluated_enemies":[{"wave_index":1,"enemy_position":3},{"wave_index":2,"enemy_position":4}],
        "drop_results":[
            {"wave_index":1,"enemy_position":3,"item_id":1,"count":1},
            {"wave_index":2,"enemy_position":4,"item_id":1,"count":4294967296u64}
        ],
        "drop_slot_count":2
    });
    assert!(validate_wave_plans(&snapshot.to_string(), &quest).is_ok());
    for (path, invalid) in [
        ("/wave_plans/1/enemies/0/source_candidate_index", json!(0)),
        ("/wave_plans/1/enemies/0/character_instance_id", json!(2)),
        ("/wave_plans/0/enemies/0/occupied_slots", json!([3, 1])),
        ("/enemy_states/0/enemy_id", json!(10)),
        ("/drop_evaluated_enemies/0/enemy_position", json!(1)),
        ("/drop_results/1", snapshot["drop_results"][0].clone()),
        ("/drop_results/1/count", json!(1)),
    ] {
        let mut changed = snapshot.clone();
        *changed.pointer_mut(path).unwrap() = invalid;
        assert!(
            validate_wave_plans(&changed.to_string(), &quest).is_err(),
            "{path}"
        );
    }
    let mut skipped_initial_reward = snapshot.clone();
    skipped_initial_reward["drop_evaluated_enemies"]
        .as_array_mut()
        .unwrap()
        .pop();
    skipped_initial_reward["drop_results"]
        .as_array_mut()
        .unwrap()
        .pop();
    skipped_initial_reward["drop_slot_count"] = json!(1);
    assert!(
        validate_wave_plans(&skipped_initial_reward.to_string(), &quest)
            .unwrap_err()
            .contains("Missing initial HP-zero reward entry")
    );
    let mut missing_boss = snapshot.clone();
    missing_boss["drop_results"].as_array_mut().unwrap().pop();
    missing_boss["drop_slot_count"] = json!(1);
    assert!(
        validate_wave_plans(&missing_boss.to_string(), &quest)
            .unwrap_err()
            .contains("drop class allocation")
    );
    let mut legacy = snapshot;
    legacy["final_wave_guaranteed_drop_reserved"] = json!(true);
    assert!(validate_wave_plans(&legacy.to_string(), &quest).is_err());
}

#[test]
fn checkpoint_inputs_resolve_the_saved_quest_and_optional_display_presence() {
    use reorsg_client::assets::game_assets::{Entry, Manifest};
    use reorsg_client::quest::checkpoint::input_entries;

    let hash = "a".repeat(64);
    let entry = |kind: &str, path: &str| Entry {
        kind: kind.into(),
        path: path.into(),
        sha256: hash.clone(),
        size_bytes: 1,
    };
    let mut manifest = Manifest {
        schema_version: 1,
        files: vec![
            entry("quest_json", "./assets/quest/6.json"),
            entry("quest_json", "./assets/quest/7.json"),
            entry("formation_csv", "./assets/data/formation/formation.csv"),
            entry(
                "character_csv",
                "./assets/data/character/character_master.csv",
            ),
            entry("skill_csv", "./assets/data/skill/skill_master.csv"),
            entry("ability_csv", "./assets/data/ability/ability_master.csv"),
            entry("offline_item_csv", "./assets/data/items.csv"),
        ],
    };
    let mut snapshot = json!({"quest_id":7,
        "quest_definition_fingerprint_sha256":hash,"formation_fingerprint_sha256":hash,
        "calculation_master_fingerprints":{
            "character":hash,"skill":hash,"ability":hash,
            "offline_item":hash
        },
        "display_metadata_fingerprints":{"character_quest_display":"","skill_quest_display":""}
    });
    let inputs = input_entries(&snapshot, &manifest).unwrap();
    assert_eq!(inputs.len(), 6);
    assert_eq!(inputs[0].path, "./assets/quest/7.json");
    let mut wrong_digest = snapshot.clone();
    wrong_digest["quest_definition_fingerprint_sha256"] = json!("b".repeat(64));
    assert!(input_entries(&wrong_digest, &manifest).is_err());
    wrong_digest = snapshot.clone();
    wrong_digest["calculation_master_fingerprints"]["skill_quest_logic"] = json!("b".repeat(64));
    assert!(input_entries(&wrong_digest, &manifest).is_err());
    manifest.files.push(entry(
        "skill_quest_display_json",
        "./assets/data/skill/skill_quest_display.json",
    ));
    assert!(input_entries(&snapshot, &manifest).is_err());
    snapshot["display_metadata_fingerprints"]["skill_quest_display"] = json!(hash);
    assert_eq!(input_entries(&snapshot, &manifest).unwrap().len(), 7);
    snapshot["calculation_master_fingerprints"]["quest_metadata"] = json!("b".repeat(64));
    assert!(input_entries(&snapshot, &manifest).is_err());
}

#[test]
fn enemy_display_bindings_are_quest_and_orientation_specific() {
    use reorsg_client::{
        assets::game_assets::Sources,
        quest::enemy_display::{Orientation, Selections},
    };
    let enemy = definition(&quest().to_string(), &BTreeSet::new())
        .unwrap()
        .enemy_status;
    let mut sources = Sources::default();
    sources.quest_enemies.insert(10, enemy.clone());
    sources.quest_enemies.insert(11, enemy);
    let hash = "a".repeat(64);
    let entry = json!({"quest_id":10,"enemy_id":9,"orientation":"left","structure_ref":123,"armature_name":"EnemyA","structure_sha256":hash});
    let document = |data| json!({"schema_version":1,"selections":data}).to_string();
    assert!(Selections::parse(&document(json!([entry, entry]))).is_err());
    let mut selections = Selections::parse(&document(json!([entry]))).unwrap();
    let models = [(
        123,
        reorsg_client::quest::character_display::RegisteredModel {
            structure_sha256: hash,
            armatures: ["EnemyA".to_owned()].into(),
        },
    )]
    .into();
    assert_eq!(
        selections
            .resolve(&sources, &models, 10, 9, Orientation::Left)
            .unwrap()
            .structure_ref,
        123
    );
    assert!(
        selections
            .resolve(&sources, &models, 10, 9, Orientation::Right)
            .is_none()
    );
    assert!(
        selections
            .resolve(&sources, &models, 11, 9, Orientation::Left)
            .is_none()
    );
    assert!(
        selections
            .resolve(&sources, &Default::default(), 10, 9, Orientation::Left)
            .is_none()
    );
    let mut other = entry.clone();
    other["orientation"] = json!("right");
    selections
        .replace(serde_json::from_value(other).unwrap(), &sources, &models)
        .unwrap();
    selections.remove(10, 9, Orientation::Left);
    assert!(
        selections
            .resolve(&sources, &models, 10, 9, Orientation::Left)
            .is_none()
    );
    assert!(
        selections
            .resolve(&sources, &models, 10, 9, Orientation::Right)
            .is_some()
    );
}

fn quest() -> Value {
    json!({"clear_rewards":[],"enemy_status":{"9":{"attribute":0,"hp":0.5,"attack":0,"defense":2.5,
        "speed":32,"skill1":1,"skill2":0,"gold":u32::MAX,"objecttype":0,"animationeffect":0}},
        "wave1":{"placement":{"mode":"fixed","slots":{"1":{"id":9,"bosstype":0,"multi":[],"drop":{}}}}}})
}

#[test]
fn enemy_fields_and_wave_references_are_strict() {
    use reorsg_client::quest::checkpoint::raw_wave_bytes;

    let wave = "{\n \"placement\" : { \"note\" : \"}\\\"{\" } \n}";
    let source = format!("{{\"wave10\":{{}},\"\\u0077ave1\":  {wave} ,\"wave2\":[]}}");
    assert_eq!(raw_wave_bytes(&source, 1).unwrap(), wave.as_bytes());
    assert!(raw_wave_bytes(&source, 0).is_err());
    assert!(raw_wave_bytes(&source, 2).is_err());
    assert!(raw_wave_bytes(&source, 3).is_err());
    assert!(raw_wave_bytes(r#"{"wave1":{},"\u0077ave1":{}}"#, 1).is_err());
    let mut large_drop = quest();
    let path = "/wave1/placement/slots/1/drop";
    let items = BTreeSet::from([5]);
    for (count, valid) in [
        (json!(4_294_967_296_u64), true),
        (json!(9_007_199_254_740_991_u64), true),
        (json!(9_007_199_254_740_992_u64), false),
        (json!(1.25), false),
    ] {
        *large_drop.pointer_mut(path).unwrap() = json!({"5":{"probability":1,"count":count}});
        assert_eq!(definition(&large_drop.to_string(), &items).is_ok(), valid);
    }

    for field in [
        "attribute",
        "hp",
        "attack",
        "defense",
        "speed",
        "skill1",
        "skill2",
        "gold",
        "objecttype",
    ] {
        let mut value = quest();
        value["enemy_status"]["9"]
            .as_object_mut()
            .unwrap()
            .remove(field);
        assert!(
            definition(&value.to_string(), &BTreeSet::new()).is_err(),
            "{field}"
        );
        value = quest();
        value["enemy_status"]["9"][field] = Value::Null;
        assert!(
            definition(&value.to_string(), &BTreeSet::new()).is_err(),
            "{field}"
        );
    }
    for (field, invalid) in [
        ("attribute", json!(4)),
        ("objecttype", json!(3)),
        ("animationeffect", Value::Null),
        ("animationeffect", json!("11")),
        ("hp", json!(-1)),
        ("hp", json!(f64::MAX)),
        ("attack", json!(f64::MAX)),
        ("defense", json!(f64::MAX)),
        ("skill1", json!(u32::MAX)),
        ("speed", json!(33)),
        ("skill1", json!("")),
        ("gold", json!(4294967296_u64)),
        ("unexpected", json!(0)),
    ] {
        let mut value = quest();
        value["enemy_status"]["9"][field] = invalid;
        assert!(
            definition(&value.to_string(), &BTreeSet::new()).is_err(),
            "{field}"
        );
    }
    let mut invalid_placement = quest();
    let slot = &mut invalid_placement["wave1"]["placement"]["slots"]["1"];
    slot.as_object_mut().unwrap().remove("bosstype");
    assert!(definition(&invalid_placement.to_string(), &BTreeSet::new()).is_err());
    invalid_placement["wave1"]["placement"]["slots"]["1"]["bosstype"] = json!(4);
    assert!(definition(&invalid_placement.to_string(), &BTreeSet::new()).is_err());
    invalid_placement["wave1"]["placement"]["slots"]["1"]["bosstype"] = json!(1);
    assert!(definition(&invalid_placement.to_string(), &BTreeSet::new()).is_err());
    let drop = &mut invalid_placement["wave1"]["placement"]["slots"]["1"]["drop"];
    *drop = json!({"5":{"probability":0,"count":1}});
    assert!(definition(&invalid_placement.to_string(), &items).is_err());
    let mut bosses = quest();
    let boss = json!({"id":9,"bosstype":1,"multi":[],"drop":{"5":{"probability":1,"count":1}}});
    bosses["wave1"]["placement"]["slots"] = json!({"1":boss,"2":boss});
    assert!(definition(&bosses.to_string(), &items).is_err());
    let mut chests = quest();
    chests["enemy_status"]["9"]["objecttype"] = json!(2);
    chests["wave1"]["placement"]["slots"]["2"] = chests["wave1"]["placement"]["slots"]["1"].clone();
    assert!(definition(&chests.to_string(), &BTreeSet::new()).is_err());

    let mut missing = quest();
    missing["enemy_status"] = json!({});
    assert!(definition(&missing.to_string(), &BTreeSet::new()).is_err());
    missing.as_object_mut().unwrap().remove("enemy_status");
    assert!(definition(&missing.to_string(), &BTreeSet::new()).is_err());
}

#[test]
fn published_skill_slots_require_json_integers_and_keep_uf_only() {
    let mut value = quest();
    value["enemy_status"]["9"]["skill1"] = json!("1");
    assert!(
        definition(&value.to_string(), &BTreeSet::new())
            .err()
            .unwrap()
            .contains("EnemyID 9 skill1")
    );
    value["enemy_status"]["9"]["skill1"] = json!(1);
    value["enemy_status"]["9"]["skill2"] = json!(1);
    assert!(definition(&value.to_string(), &BTreeSet::new()).is_err());
    value["enemy_status"]["9"]["skill1"] = json!(0);
    let parsed = definition(&value.to_string(), &BTreeSet::new()).unwrap();
    assert_eq!(
        (
            parsed.enemy_status["9"].skill1,
            parsed.enemy_status["9"].skill2
        ),
        (0, 1)
    );
    value["enemy_status"]["9"]["skill2"] = json!(0);
    assert!(definition(&value.to_string(), &BTreeSet::new()).is_ok());
}

#[test]
fn character_master_preserves_empty_and_populated_skill_slots() {
    use reorsg_client::assets::character_source;
    let csv = |skill: &str, uf: &str| {
        format!(
            "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n1356,0,0,100,1,1,1,{skill},{uf},0,0,0,0,0\n"
        )
    };
    let known = BTreeSet::from([123, 456]);
    for (skill, uf, ids, limit, mapping) in [
        ("0", "0", vec![], 0, json!({"skill1_id":0,"skill2_id":0})),
        (
            "123",
            "0",
            vec![123],
            100,
            json!({"skill1_id":123,"skill2_id":0}),
        ),
        (
            "0",
            "456",
            vec![456],
            100,
            json!({"skill1_id":0,"skill2_id":456}),
        ),
        (
            "123",
            "456",
            vec![123, 456],
            200,
            json!({"skill1_id":123,"skill2_id":456}),
        ),
    ] {
        let data = character_source::parse(&csv(skill, uf)).unwrap();
        let loadout = &data[&1356].loadout;
        loadout.validate(&known, &BTreeSet::new()).unwrap();
        assert_eq!(loadout.skill_ids(), ids);
        let slots = loadout.quest_mapping().unwrap();
        slots.validate(&known).unwrap();
        assert_eq!(slots.gauge_limit(), limit);
        assert_eq!(json!(slots), mapping);
    }
    assert!(character_source::parse(&csv("", "0")).is_err());
    assert!(character_source::parse(&csv("123", "123")).is_err());
    let unknown = character_source::parse(&csv("0", "789")).unwrap();
    assert!(
        unknown[&1356]
            .loadout
            .validate(&known, &BTreeSet::new())
            .is_err()
    );
}

#[test]
fn unresolved_skill_blocks_only_its_quest() {
    use reorsg_client::assets::game_assets::{manifest, sources};
    use std::collections::BTreeMap;
    let mut unresolved = quest();
    unresolved["enemy_status"]["9"]["skill1"] = json!(2);
    let mut resolved = quest();
    resolved["enemy_status"]["9"]["hp"] = json!(90);
    let metadata_path = "./assets/quest/2.json";
    let display_path = "./assets/data/character/character_quest_display.json";
    let skill_display_path = "./assets/data/skill/skill_quest_display.json";
    let character_path = "./assets/data/character/character_master.csv";
    let mut files = BTreeMap::from([
        (display_path.into(), json!({"schema_version":1,"characters":{"1009":{"animationeffect":17}}}).to_string()),
        (skill_display_path.into(), json!({"schema_version":1,"skills":{
            "1":{"voice":17,"skillcost":0},"3":{"voice":0,"skillcost":100}
        }}).to_string()),
        (character_path.into(), concat!(
            "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n",
            "1009,0,0,100,1,1,1,1,0,0,0,0,0,0\n"
        ).into()),
        ("./assets/data/skill/skill_master.csv".into(), concat!(
            "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
            "1,,,ENEMY_ONE_ATTACK,,1,0,0,42\n",
            "3,,,FLAT_RND_3,,1,0,0,42\n",
            "4,,,ALL_FRIEND_HEAL_HP,,1,0,0,42\n"
        ).into()),
        ("./assets/quest/1.json".into(), unresolved.to_string()),
        ("./assets/quest/2.json".into(), resolved.to_string()),
    ]);
    let entries: Vec<_> = files
        .iter()
        .map(|(path, text): (&String, &String)| {
            json!({
                "path":path,"kind":if path == display_path {
                    "character_quest_display_json"
                } else if path == skill_display_path {
                    "skill_quest_display_json"
                } else if path == character_path {
                    "character_csv"
                } else if path.ends_with(".csv") {"skill_csv"} else {"quest_json"},
                "sha256":"a".repeat(64),"size_bytes":text.len()
            })
        })
        .collect();
    let manifest_text = json!({"schema_version":1,"files":entries}).to_string();
    let manifest = manifest(&manifest_text).unwrap();
    let parsed = sources(&manifest, &files).unwrap();
    let mut catalog = reorsg_client::assets::catalog::Catalog::default();
    catalog
        .validate(&manifest_text, &serde_json::to_string(&files).unwrap())
        .unwrap();
    let effect_input = json!({"side":"RIGHT","bossType":2,"trayType":5,"hasTarget":false});
    assert_eq!(
        catalog.quest_skill_timing(1).unwrap(),
        json!({"timingGate":0,"range":"other"})
    );
    assert_eq!(
        catalog.quest_skill_timing(3).unwrap(),
        json!({"timingGate":1,"range":"other"})
    );
    assert!(catalog.quest_skill_timing(4).is_err());
    assert!(catalog.quest_skill_timing(2).is_err());
    assert_eq!(catalog.quest_skill_voice(1).unwrap(), Some(17));
    assert_eq!(catalog.quest_skill_voice(3).unwrap(), None);
    assert_eq!(catalog.quest_skill_voice(4).unwrap(), None);
    assert!(catalog.quest_skill_voice(2).is_err());
    let ally = catalog
        .quest_attack_effect(2, 1009, true, effect_input.clone(), None)
        .unwrap();
    assert_eq!(ally["effect"], "effect_hit_17_b");
    let enemy = catalog
        .quest_attack_effect(2, 9, false, effect_input.clone(), None)
        .unwrap();
    assert_eq!(enemy["effect"], "effect_hit_11_r");
    assert!(
        catalog
            .quest_attack_effect(3, 9, false, effect_input, None)
            .is_err()
    );
    let ready = catalog.quest_ready(&json!(2));
    assert_eq!(ready["kind"], "missing");
    assert_eq!(ready["code"], "QUEST_DATA_MISSING");
    assert!(
        ready["blockers"]
            .as_array()
            .unwrap()
            .contains(&json!("missing_ability_csv"))
    );
    let mut complete_files = files.clone();
    let mut complete_entries = manifest
        .files
        .iter()
        .map(|entry| serde_json::to_value(entry).unwrap())
        .collect::<Vec<_>>();
    for (path, kind, text) in [
        (
            "./assets/data/ability/ability_master.csv",
            "ability_csv",
            "ID,Name,Description,Effect,Condition,EffectLevel,Attribute\n1,,,SELF_BUFF_ATK,ALWAYS,1,\n",
        ),
        (
            "./assets/data/tactics/tactics_master.csv",
            "tactics_csv",
            "ID,Name,Description,TP,Target,LimitType,Limit,Effect,EffectLevel,Talent,IconID\n1,,,0,PARTY_ALL,Time,5,BUFF_ATK_DEF,7,0,42\n",
        ),
        (
            "./assets/data/formation/formation.csv",
            "formation_csv",
            "ID,Name,Description,GridID1,Effect,GridID2,Effect,GridID3,Effect,GridID4,Effect,GridID5,Effect\n1,Example,,1,NONE,,,,,,,,\n",
        ),
        (
            "./assets/data/items.csv",
            "offline_item_csv",
            "ID,Name,IconFileName\n5,Example,\n",
        ),
    ] {
        complete_files.insert(path.to_owned(), text.to_owned());
        complete_entries
            .push(json!({"path":path,"kind":kind,"size_bytes":text.len(),"sha256":"b".repeat(64)}));
    }
    complete_entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let mut complete_catalog = reorsg_client::assets::catalog::Catalog::default();
    complete_catalog
        .validate(
            &json!({"schema_version":1,"files":complete_entries}).to_string(),
            &serde_json::to_string(&complete_files).unwrap(),
        )
        .unwrap();
    assert_eq!(
        complete_catalog.quest_ready(&json!(1))["kind"],
        "invalid_published_data"
    );
    let readiness = complete_catalog.quest_ready(&json!(2));
    assert_eq!(readiness["ok"], true, "{readiness}");
    let resources = complete_catalog
        .quest_admission_resources(
            2,
            &json!({"formation_id": 1, "members":[{"character_id":1009,"position_no":1,"ability_ids":[0,0],"follower_character_ids":[0,0]}]}).to_string(),
        )
        .unwrap();
    assert_eq!(resources["characters"], json!([1009]));
    assert_eq!(resources["enemies"], json!([9]));
    assert!(
        resources["voices"]
            .as_array()
            .unwrap()
            .contains(&json!("voice/vo_char_1009_017_hca.hca"))
    );
    assert_eq!(
        complete_catalog.quest_entries(),
        json!([
            {"quest_id":1,"wave_count":1,"readiness":complete_catalog.quest_ready(&json!(1))},
            {"quest_id":2,"wave_count":1,"readiness":readiness}
        ])
    );
    let mut partial_files = complete_files.clone();
    partial_files.remove(metadata_path);
    let mut partial_catalog = reorsg_client::assets::catalog::Catalog::default();
    partial_catalog
        .validate(
            &json!({"schema_version":1,"files":complete_entries}).to_string(),
            &serde_json::to_string(&partial_files).unwrap(),
        )
        .unwrap();
    let unavailable = partial_catalog.quest_ready(&json!(2));
    assert_eq!(unavailable["kind"], "unavailable");
    assert_eq!(
        unavailable["blockers"],
        json!(["unavailable_quest_definition"])
    );
    let corrupt_metadata =
        json!({"ok":false,"kind":"corrupt","path":metadata_path,"diagnostic":"hash_mismatch"});
    partial_catalog.set_status(json!({"failures":[corrupt_metadata]}));
    assert_eq!(
        partial_catalog.quest_entries()[1]["readiness"],
        corrupt_metadata
    );
    assert_ne!(
        partial_catalog.quest_entries()[0]["readiness"],
        corrupt_metadata
    );
    assert_eq!(partial_catalog.quest_ready(&json!(2)), corrupt_metadata);
    assert!(partial_catalog.quest_entries()[1]["wave_count"].is_null());
    partial_catalog.set_status(json!({"failures":[corrupt_metadata]}));
    assert_eq!(
        partial_catalog
            .quest_checkpoint_inputs(
                r#"{"quest_id":2}"#,
                &json!({"schema_version":1,"files":complete_entries}).to_string(),
            )
            .unwrap()["blocked"],
        corrupt_metadata
    );
    let available_entries = complete_entries
        .iter()
        .filter(|entry| entry["path"] != "./assets/quest/1.json")
        .collect::<Vec<_>>();
    partial_files.remove("./assets/quest/1.json");
    partial_catalog
        .validate(
            &json!({"schema_version":1,"files":available_entries}).to_string(),
            &serde_json::to_string(&partial_files).unwrap(),
        )
        .unwrap();
    assert_eq!(
        partial_catalog.revision_feature_status(false)["kind"],
        "missing"
    );
    assert_eq!(partial_catalog.revision_feature_status(true)["ok"], true);
    partial_files.remove("./assets/quest/2.json");
    partial_catalog
        .validate(
            &json!({"schema_version":1,"files":available_entries}).to_string(),
            &serde_json::to_string(&partial_files).unwrap(),
        )
        .unwrap();
    assert_eq!(partial_catalog.revision_feature_status(true)["ok"], true);
    let path = "./assets/quest/1.json";
    let invalid_definition = complete_files[path].replace("\"wave1\"", "\"wave2\"");
    let mut invalid_entries = complete_entries.clone();
    invalid_entries
        .iter_mut()
        .find(|entry| entry["path"] == path)
        .unwrap()["size_bytes"] = json!(invalid_definition.len());
    let mut invalid_files = complete_files.clone();
    invalid_files.insert(path.into(), invalid_definition);
    let mut invalid_catalog = reorsg_client::assets::catalog::Catalog::default();
    invalid_catalog
        .validate(
            &json!({"schema_version":1,"files":invalid_entries}).to_string(),
            &serde_json::to_string(&invalid_files).unwrap(),
        )
        .unwrap();
    let invalid_quest = invalid_catalog.quest_ready(&json!(1));
    assert_eq!(invalid_quest["kind"], "invalid_published_data");
    assert_eq!(invalid_quest["path"], path);
    assert!(
        invalid_quest["diagnostic"]
            .as_str()
            .unwrap()
            .contains("wave2")
    );
    assert_eq!(invalid_catalog.quest_ready(&json!(2))["ok"], true);
    let revision = invalid_catalog.revision_quest_status();
    assert_eq!(revision["quest_id"], 1);
    assert_eq!(revision["path"], path);
    assert_eq!(revision["diagnostic"], invalid_quest["diagnostic"]);
    {
        let path = "./assets/quest/2.json";
        let mut undecodable = serde_json::to_value(&complete_files).unwrap();
        undecodable[path] = Value::Null;
        let mut catalog = reorsg_client::assets::catalog::Catalog::default();
        catalog
            .validate(
                &json!({"schema_version":1,"files":complete_entries}).to_string(),
                &undecodable.to_string(),
            )
            .unwrap();
        assert_eq!(
            catalog.quest_ready(&json!(1))["kind"],
            "invalid_published_data"
        );
        let invalid = catalog.quest_ready(&json!(2));
        assert_eq!(invalid["kind"], "invalid_published_data");
        assert_eq!(invalid["path"], path);
        assert!(
            invalid["diagnostic"]
                .as_str()
                .unwrap()
                .ends_with(":invalid_utf8")
        );
        assert!(catalog.fixed_feature_diagnostic(path).unwrap().is_some());
    }
    let invalid_manifest = json!({"schema_version":1,"files":invalid_entries}).to_string();
    let checkpoint = json!({"quest_id":1}).to_string();
    assert_eq!(
        invalid_catalog
            .quest_checkpoint_inputs(&checkpoint, &invalid_manifest)
            .unwrap()["blocked"],
        invalid_quest
    );
    assert!(catalog.party_character_abilities().is_err());
    let options = complete_catalog.party_character_abilities().unwrap();
    assert_eq!(
        options["formations"],
        json!([
            {"formation_id":1,"name":"Example","positions":[1],"position_effects":{"1":null}}
        ])
    );
    assert_eq!(options["characters"][0]["character_id"], 1009);
    let empty = json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0});
    let mut economy = json!({"initialized":true,"story_read_flags":{},"quest_clear_flags":{},
        "balances":{"1":0,"2":0,"3":0,"4":0},"episode_pt_by_character_id":{},
        "inventory_revision":0,"next_owned_instance_id":5,"offline_balance_revision":0,
        "next_run_id":1,"next_gacha_operation_id":1,"last_gacha_time_us":"0",
        "gacha_receipts":{},"results":{},"applied_runs":[],
        "owned_characters":vec![empty; 9_999]});
    for id in 1..=4 {
        economy["owned_characters"][id - 1] = json!({
            "owned_instance_id":id,"character_id":1009,"level":1,"limit_break":0
        });
    }
    let grid = |order| {
        complete_catalog
            .saved_party_choices(&economy, &Value::Null, &order)
            .unwrap()["candidate_grid"]
            .clone()
    };
    let mut equipped = economy.clone();
    equipped["owned_unit_settings_revision"] = json!(1);
    equipped["owned_unit_settings"] = json!({});
    for (id, slots) in [(1, [0, 0]), (2, [4, 0]), (3, [2, 1]), (4, [1, 0])] {
        equipped["owned_unit_settings"][id.to_string()] = json!({"quest_arena_ability_ids":slots,"guild_battle_ability_ids":[0,0],"follower_owned_instance_ids":[0,0]});
    }
    let sorted = complete_catalog
        .owned_list(&equipped, &json!({"sort":"ability","display":"ability"}))
        .unwrap();
    assert_eq!(
        sorted
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["owned_instance_id"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![1, 4, 2, 3]
    );
    assert_eq!(sorted[0]["display_value"], "未装備 / 未装備");
    let candidates = grid(json!({"sort":"acquisition"}));
    assert_eq!(candidates["scene"], "quest/quest_edit_formation");
    assert_eq!(candidates["frame"], "ui.window.unit_single");
    let remove = json!({"reference":"ui.button.select_remove_unit_single","row":0,"column":0});
    assert_eq!(candidates["remove"], remove);
    assert_eq!(
        candidates["candidates"],
        json!([
            {"owned_instance_id":1,"row":0,"column":1},
            {"owned_instance_id":2,"row":0,"column":2},
            {"owned_instance_id":3,"row":1,"column":0},
            {"owned_instance_id":4,"row":1,"column":1}
        ])
    );
    let filtered = grid(json!({"attribute":1}));
    assert_eq!(filtered["remove"], remove);
    assert_eq!(filtered["candidates"], json!([]));
    let reversed = grid(json!({"sort":"acquisition","descending":true}));
    assert_eq!(reversed["remove"], remove);
    assert_eq!(
        reversed["candidates"][0],
        json!({"owned_instance_id":4,"row":0,"column":1})
    );
    assert_eq!(options["abilities"][0]["ability_id"], 1);
    assert_eq!(
        options["abilities"][0]["allowed_attributes"],
        json!([0, 1, 2, 3])
    );
    let hash = "a".repeat(64);
    let enemy_selection = json!({"quest_id":2,"enemy_id":9,"orientation":"right","structure_ref":17,"armature_name":"Fixture","structure_sha256":hash});
    let saved = json!({"schema_version":1, "selections":[enemy_selection]}).to_string();
    let model_document = json!({"17":{"armatures":["Fixture"],"structure_sha256":hash}});
    let models = &model_document.to_string();
    assert_eq!(
        catalog
            .resolve_enemy_display(&saved, r#"[2,9,"right"]"#, models)
            .unwrap(),
        enemy_selection
    );
    assert_eq!(
        catalog
            .resolve_enemy_display(&saved, r#"[1,9,"right"]"#, models)
            .unwrap(),
        Value::Null
    );
    assert_eq!(
        catalog
            .resolve_enemy_display(&saved, r#"[2,9,"right"]"#, "{}")
            .unwrap(),
        Value::Null
    );
    let wrong_model = json!({"17":{"armatures":["Fixture"],"structure_sha256":"b".repeat(64)}});
    assert_eq!(
        catalog
            .resolve_enemy_display(&saved, r#"[2,9,"right"]"#, &wrong_model.to_string())
            .unwrap(),
        Value::Null
    );
    assert_eq!(parsed.quest_enemies[&2]["9"].objecttype, 0);
    assert!(parsed.rewards["2"].is_empty());
    for bad in [
        None,
        Some(Value::Null),
        Some(json!([{"item_id":99,"count":1}])),
        Some(json!([{"item_id":1,"count":1},{"item_id":1,"count":1}])),
    ] {
        let mut missing_rewards = files.clone();
        let mut invalid = resolved.clone();
        match bad {
            Some(value) => invalid["clear_rewards"] = value,
            None => {
                invalid.as_object_mut().unwrap().remove("clear_rewards");
            }
        }
        missing_rewards.insert("./assets/quest/2.json".into(), invalid.to_string());
        let missing = sources(&manifest, &missing_rewards).unwrap();
        assert!(
            missing.quest_blockers[&2]
                .iter()
                .any(|reason| reason.contains("clear_rewards"))
        );
    }
    files.insert("./assets/quest/1.json".into(), "{}".into());
    let invalid_definition = sources(&manifest, &files).unwrap();
    assert!(
        invalid_definition.quest_blockers[&1]
            .iter()
            .any(|reason| reason.starts_with("invalid_quest_definition:"))
    );
    assert!(invalid_definition.quest_blockers[&2].is_empty());
    assert!(!invalid_definition.quest_enemies.contains_key(&1));
    assert!(!invalid_definition.quest_waves.contains_key(&1));
    let sources = parsed;
    assert!(
        sources.quest_blockers[&1]
            .contains("unresolved_enemy_skill:QuestID 1 EnemyID 9 skill1=2: not in Skill Master")
    );
    assert!(sources.quest_blockers[&2].is_empty());
    assert_eq!(sources.quest_enemies.len(), 2);
    assert_eq!(sources.quest_waves[&2].len(), 1);
    assert_eq!(sources.quest_enemies[&1]["9"].hp, 0.5);
    assert_eq!(sources.quest_enemies[&2]["9"].hp, 90.0);
    assert_eq!(sources.quest_enemies[&1]["9"].gold, u32::MAX);
    assert!(!sources.blockers.contains("missing_enemy_json"));
}

#[test]
fn quest_combatant_wire_rejects_removed_keys_and_derived_flag_mismatch() {
    use reorsg_client::quest::checkpoint::validate_combatant_states;
    let state = json!({
        "hp":"3f800000","individual_turn_count":0,"remaining_wait_seconds":"00000000",
        "remaining_wait_max_seconds":"00000000","speed_base":1,"speed_current":1,
        "order_score":"00000000","act_time_enabled":true,"skill_gauge":0,
        "buff_debuff_state":1,"buff_debuff_effect":{"attack_buff":"3f000000",
        "attack_debuff":"00000000","defense_buff":"00000000","defense_debuff":"00000000"},
        "status_abnormalities":[],"skill_state":{"skill_id":1,"activation_count":0},
        "uf_skill_state":{"skill_id":0,"activation_count":0},"ability_states":[],"skill_temporary_effects":[],"skill_reaction_used_effects":[3,12],
        "skill_next_attack_damage":[{"source_skill_id":1,"damage_multiplier":"3f800000"}],"skill_special_effects":[]
    });
    let mut ally = state.clone();
    let slot = json!({"ability_id":0,"activation_count":0,"activated_this_turn":false,"ally_ko_stack_count":0});
    ally["ability_states"] = json!([slot, slot]);
    let both = |enemy: Value| json!({"resume_wave_index":1,"ally_states":[{"state":ally}],"enemy_states":[{"state":enemy}]});
    assert!(validate_combatant_states(&both(state.clone())).is_ok());
    let base = game_logic::model::CharacterBattle {
        id: 42,
        hp: game_logic::model::HitPoints {
            max_hp: 2.0,
            current_hp: 2.0,
        },
        ..Default::default()
    };
    let restored =
        reorsg_client::quest::checkpoint::restore_combatant(&ally, base, true, 1).unwrap();
    assert_eq!(restored.actor.id, 42);
    assert_eq!(restored.actor.hp.max_hp, 2.0);
    assert_eq!(restored.actor.hp.current_hp, 1.0);
    assert_eq!(restored.actor.buff_debuff_effect.attack_buff, 0.5);
    assert_eq!(restored.actor.ability_states.len(), 2);
    assert_eq!(restored.timing.speed_current, 1);
    assert_eq!(restored.individual_turn_count, 0);
    assert_eq!(restored.skill_gauge, 0);
    assert_eq!(
        restored
            .skill_reaction_used_effects
            .into_iter()
            .map(|effect| effect as u32)
            .collect::<Vec<_>>(),
        [3, 12]
    );
    assert_eq!(
        restored.next_normal_attack[0].damage_multiplier.value(),
        1.0
    );
    let mut carried = both(state.clone());
    carried["ally_states"][0]["state"]["individual_turn_count"] = json!(1);
    assert!(validate_combatant_states(&carried).is_err());
    carried["resume_wave_index"] = json!(2);
    assert!(validate_combatant_states(&carried).is_ok());
    carried["enemy_states"][0]["state"]["individual_turn_count"] = json!(1);
    assert!(validate_combatant_states(&carried).is_err());
    let mut removed = state.clone();
    removed["transient_flags"] = json!({});
    assert!(validate_combatant_states(&both(removed)).is_err());
    let mut old = state.clone();
    old.as_object_mut()
        .unwrap()
        .remove("skill_reaction_used_effects");
    assert!(validate_combatant_states(&both(old)).is_err());
    for invalid in [json!([12, 3]), json!([3, 3]), json!([0]), json!(["3"])] {
        let mut corrupt = state.clone();
        corrupt["skill_reaction_used_effects"] = invalid;
        assert!(validate_combatant_states(&both(corrupt)).is_err());
    }
    let mut wrong_flags = state;
    wrong_flags["buff_debuff_state"] = json!(0);
    assert!(validate_combatant_states(&both(wrong_flags)).is_err());
}
