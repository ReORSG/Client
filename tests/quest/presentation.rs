use reorsg_client::presentation::quest::QuestPresentation;
use serde_json::json;

#[test]
fn quest_hud_models_confirmed_glyphs_and_timing() {
    use reorsg_client::presentation::quest_hud::{
        HpBar, NumberAnimation, NumberFont, ally_hp_fill, interpolated_hp, number_glyphs,
        special_damage_effect, status_icon_candidates, wait_mask_position,
    };

    let glyphs = number_glyphs(NumberFont::MaximumHp, 12.8, 0).unwrap();
    assert_eq!(
        glyphs
            .iter()
            .map(|glyph| (glyph.frame.as_str(), glyph.x))
            .collect::<Vec<_>>(),
        [
            ("q7_hpup000p.png", -36.0),
            ("q7_hpup0001.png", 0.0),
            ("q7_hpup0002.png", 36.0)
        ]
    );
    assert!(
        number_glyphs(NumberFont::Damage, 30.0, 1 << 2)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        number_glyphs(NumberFont::Damage, 0.0, 0).unwrap()[0].frame,
        "q7_damage0000.png"
    );
    assert_eq!(
        number_glyphs(NumberFont::Wait, 5.9, 0).unwrap()[0].frame,
        "q5_bar5005.png"
    );
    assert!(number_glyphs(NumberFont::Wait, 6.0, 0).unwrap().is_empty());
    assert_eq!(wait_mask_position(2.0, 4.0, 80.0), Some(56.0));
    assert_eq!(wait_mask_position(0.0, 4.0, 80.0), None);
    assert_eq!(special_damage_effect(7), Some("effect_damage_12"));
    assert_eq!(special_damage_effect(13), None);
    assert_eq!(
        status_icon_candidates(&[8, 5, 4, 4, 2]),
        [
            vec!["q7_smark00.png", "q7_smark30.png"],
            vec!["q7_smark01.png"]
        ]
    );

    let mut heal = NumberAnimation::new(NumberFont::Heal, 0.1).unwrap();
    heal.advance(0.625);
    assert_eq!((heal.opacity(), heal.y), (Some(0.0), 0.0));
    heal.advance(0.15);
    assert_eq!((heal.opacity(), heal.y), (Some(0.5), 7.5));
    heal.advance(0.15);
    heal.advance(0.5);
    assert_eq!((heal.opacity(), heal.y), (Some(1.0), 15.0));
    heal.advance(0.3);
    assert_eq!((heal.opacity(), heal.y), (None, 30.0));

    assert_eq!(interpolated_hp(10.0, 2.0, 0.1), 10.0);
    assert_eq!(interpolated_hp(10.0, 2.0, 0.6), 6.0);
    assert_eq!(interpolated_hp(2.0, 10.0, 1.1), 10.0);
    assert_eq!(
        HpBar::Ally.frames(),
        ["q7_hpbar_0000.png", "q7_hpbar_0001.png"]
    );
    assert_eq!(ally_hp_fill(20, 100), Some((0.2, true)));
    assert_eq!(ally_hp_fill(21, 100), Some((0.21, false)));
    assert_eq!(ally_hp_fill(0, 0), None);
}

#[test]
fn portrait_geometry_centers_the_scaled_longest_side() {
    use reorsg_client::presentation::geometry::dispatch;

    for (size, expected) in [
        ([64, 128, 96], json!([24.0, 0.0, 48.0, 96.0])),
        ([128, 64, 96], json!([0.0, 24.0, 96.0, 48.0])),
        ([40, 40, 96], json!([0.0, 0.0, 96.0, 96.0])),
    ] {
        assert_eq!(dispatch("portraitRect", &json!(size)), Ok(expected));
    }
    assert!(dispatch("portraitRect", &json!([0, 0, 96])).is_err());
}

#[test]
fn normal_hit_options_track_reactions_per_confirmed_target_and_action() {
    use reorsg_client::presentation::geometry::dispatch;
    let hits = json!([
        {"targetInstanceId":1,"outcome":"other","options":16},
        {"targetInstanceId":1,"outcome":"calculated","options":64},
        {"targetInstanceId":1,"outcome":"evaded","options":0},
        {"targetInstanceId":2,"outcome":"evaded","options":0},
        {"targetInstanceId":1,"outcome":"calculated","options":1}
    ]);
    assert_eq!(
        dispatch("normalHitOptions", &json!([hits])),
        Ok(json!([16, 64, 264, 256, 9]))
    );
    assert_eq!(
        dispatch("normalHitOptions", &json!([[hits[1]]])),
        Ok(json!([64]))
    );
    let mut view = QuestPresentation::default();
    view.call("addCharacter", &json!([1, {"x":0,"y":0}]))
        .unwrap();
    view.call("beginRequest", &json!([1, 1])).unwrap();
    let timing = json!({"type":1,"sideFlag":true,"gx":2,"start":0,"span":0,"spanFlip":0,"flipped":false,"options":0});
    let first = json!({"target_instance":1,"damage":31,"options":64});
    let second = json!({"target_instance":1,"damage":42,"options":8});
    for hit in [&first, &second] {
        view.call("scheduleNormalHit", &json!([1, 1, timing, hit]))
            .unwrap();
    }
    view.call("advance", &json!([0])).unwrap();
    let rest_camera = view.camera();
    assert_eq!(
        view.call("takeDamageRecord", &json!([1, 1, true])).unwrap(),
        json!({"options":8,"hit":second})
    );
    assert_eq!(
        view.call("takeDamageRecord", &json!([1, 1, true])).unwrap(),
        serde_json::Value::Null
    );
    assert_eq!(view.call("advance", &json!([30])).unwrap(), rest_camera);
    assert_eq!(
        view.call("takeDamageRecord", &json!([1, 1, false]))
            .unwrap(),
        json!({"options":64,"hit":first})
    );
    assert_ne!(view.call("advance", &json!([60])).unwrap(), rest_camera);
}

#[test]
fn attack_skill_delay_uses_hit_group_and_mirrored_target_position() {
    use reorsg_client::presentation::geometry::hit_delay;
    let mut timing = json!({"skillTiming":{
        "movements":[{"name":"blank","sourceDuration":15},{"name":"span","sourceDuration":30},
            {"name":"span_repeat","sourceDuration":60},{"name":"span6","sourceDuration":45}],
        "timingGate":1, "range":"horizontal_row", "gx":0, "gy":1,
        "representativeGx":1, "representativeGy":1, "sideFlag":false,
        "recordIndex":3, "hitGroupIndex":1, "repeatCount":2
    }});
    assert_eq!(hit_delay(&timing), Ok(2.0));
    let movements = timing["skillTiming"]["movements"].as_array_mut().unwrap();
    movements[3]["sourceDuration"] = json!(-1);
    assert!(hit_delay(&timing).is_err());
    timing["skillTiming"]["movements"]
        .as_array_mut()
        .unwrap()
        .pop();
    assert_eq!(hit_delay(&timing), Ok(2.75));
    timing["skillTiming"]["timingGate"] = json!(0);
    assert_eq!(hit_delay(&timing), Ok(2.25));
    timing["skillTiming"]["hitGroupIndex"] = json!(2);
    assert!(hit_delay(&timing).is_err());

    timing["skillTiming"]["hitGroupIndex"] = json!(0);
    timing["skillTiming"]["movements"] = json!([]);
    let mut view = QuestPresentation::default();
    view.call("addCharacter", &json!([1,{"x":0,"y":0}]))
        .unwrap();
    view.call("advance", &json!([0])).unwrap();
    view.call("beginRequest", &json!([1, 1])).unwrap();
    for (index, (gate, damage, options, bypass)) in [
        (0, 0, 0, true),
        (0, -1, 0, false),
        (1, 0, 0, false),
        (1, 0, 8, true),
    ]
    .into_iter()
    .enumerate()
    {
        timing["skillTiming"]["timingGate"] = json!(gate);
        timing["damage"] = json!(damage);
        timing["options"] = json!(options);
        view.call("scheduleDamage", &json!([1, 1, timing])).unwrap();
        view.call("advance", &json!([index + 1])).unwrap();
        assert_eq!(
            view.call("takeDamage", &json!([1, 1, true])).unwrap(),
            json!(bypass)
        );
        if !bypass {
            assert_eq!(
                view.call("takeDamage", &json!([1, 1, false])).unwrap(),
                json!(true)
            );
        }
    }

    let mut single = timing["skillTiming"].clone();
    single.as_object_mut().unwrap().remove("movements");
    single["timingGate"] = json!(0);
    single["repeatCount"] = json!(1);
    single["hitGroupIndex"] = json!(0);
    let hit = json!({"target_instance":1,"damage":7,"options":0,"timing":single});
    let mut invalid = hit.clone();
    invalid["target_instance"] = json!(99);
    assert!(
        view.call("scheduleSkillHits", &json!([[hit, invalid], []]))
            .is_err()
    );
    view.call("advance", &json!([5])).unwrap();
    assert_eq!(
        view.call("takeBattleDamage", &json!([])).unwrap(),
        json!([])
    );

    let mut deferred = hit.clone();
    deferred["timing"]["timingGate"] = json!(1);
    deferred["timing"]["repeatCount"] = json!(null);
    deferred["timing"]["hitGroupIndex"] = json!(null);
    assert!(
        view.call("scheduleSkillHits", &json!([[hit, deferred], []]))
            .is_err()
    );
    let mut repeated = hit.clone();
    repeated["timing"]["timingGate"] = json!(1);
    repeated["timing"]["repeatCount"] = json!(3);
    repeated["timing"]["hitGroupIndex"] = json!(2);
    assert_eq!(
        view.call("scheduleSkillHits", &json!([[hit, repeated], []]))
            .unwrap(),
        json!({"scheduled":2})
    );
    view.call("advance", &json!([6])).unwrap();
    let records = view.call("takeBattleDamage", &json!([])).unwrap();
    assert_eq!(records.as_array().unwrap().len(), 2);
    assert_eq!(records[0]["hit"], hit);
}

#[test]
fn foreground_clock_scales_jump_and_clear_keeps_request_generation() {
    let mut view = QuestPresentation::default();
    view.call("addCharacter", &json!([1,{"x":0.0,"y":0.0}]))
        .unwrap();
    view.call("advance", &json!([0])).unwrap();
    view.call("changeSpeed", &json!([0, 2])).unwrap();
    view.call("beginRequest", &json!([1, 1])).unwrap();
    view.call("jump", &json!([1,1,{"x":100.0,"y":0.0}]))
        .unwrap();
    view.call("advance", &json!([50])).unwrap();
    let character = view.call("character", &json!([1])).unwrap();
    assert_eq!(character["current"], json!({"x":50.0,"y":120.0}));
    assert!(view.call("advance", &json!([49])).is_err());
    view.call("setForeground", &json!([true])).unwrap();
    view.call("advance", &json!([100])).unwrap();
    let landed = view.call("character", &json!([1])).unwrap();
    assert_eq!(landed["current"], json!({"x":100.0,"y":0.0}));
    view.call("setForeground", &json!([false])).unwrap();
    view.call("clear", &json!([])).unwrap();
    view.call("addCharacter", &json!([1,{"x":0.0,"y":0.0}]))
        .unwrap();
    assert!(view.call("beginRequest", &json!([1, 1])).is_err());
}
