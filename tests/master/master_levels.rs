use reorsg_client::assets::{ability_source, master_source::parse_published_csv};

fn skill(effect: &str, main: &str, probability: &str) -> String {
    format!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n1,,,{effect},,{main},0,{probability},42\n"
    )
}

#[test]
fn required_skill_levels_start_at_one() {
    for level in ["1", "7", "8"] {
        assert!(parse_published_csv(&skill("ENEMY_ONE_ATTACK", level, "0")).is_ok());
    }
    for level in ["", "0", "9"] {
        assert!(parse_published_csv(&skill("ENEMY_ONE_ATTACK", level, "0")).is_err());
    }
    assert!(parse_published_csv(&skill("FRIEND_ONE_REVIVE", "3", "0")).is_ok());
    assert!(parse_published_csv(&skill("FRIEND_ONE_REVIVE", "4", "0")).is_ok());
    assert!(parse_published_csv(&skill("FRIEND_ONE_REVIVE", "5", "0")).is_err());
    for level in ["1", "5"] {
        assert!(parse_published_csv(&skill("ENEMY_STATUS_BLIND", "0", level)).is_ok());
    }
    for level in ["", "0", "6"] {
        assert!(parse_published_csv(&skill("ENEMY_STATUS_BLIND", "0", level)).is_err());
    }
}

#[test]
fn skill_battle_values_keep_each_effects_units_and_order() {
    let records = parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "1,,,RND_2_5,DAMAGE_X2+SELF_HEAL_HP+FRIEND_CANCEL_ABNORMAL,4,2,3,42\n",
        "2,,,ENEMY_STATUS_BLIND,,0,0,3,42\n",
        "3,,,FLAT_RND_3,,4,0,0,42\n",
    )).unwrap();
    let random = records[0].battle_values().unwrap();
    assert_eq!(random.main_value, Some(0.55));
    use reorsg_client::assets::master_source::AdditionalEffect;
    assert_eq!(
        random.sub_effects,
        [
            AdditionalEffect::DoubleDamagePerHit { probability: 0.30 },
            AdditionalEffect::HealSelf { max_hp_rate: 0.25 },
            AdditionalEffect::CancelFriendAbnormality,
        ]
    );
    assert_eq!(
        records[1].battle_values().unwrap().status_probability,
        Some(0.60)
    );
    assert_eq!(records[2].battle_values().unwrap().main_value, Some(3000.0));
    let rate = records[0].quest_attack_component(0.0).unwrap();
    assert_eq!(rate.random_hit_range, Some((2, 5)));
    assert_eq!(rate.effect.correction_value, 0.55);
    assert_eq!(
        rate.effect.target_side,
        game_logic::model::SkillTargetSide::Enemy
    );
    let fixed = records[2].quest_attack_component(0.0).unwrap();
    assert_eq!(fixed.random_hit_range, Some((3, 3)));
    assert_eq!(
        fixed.effect.damage_value_type,
        game_logic::model::SkillDamageValueType::Fixed
    );
    assert_eq!(fixed.effect.correction_value, 3000.0);
    assert!(records[1].quest_attack_component(0.0).is_err());
    use game_logic::model::{
        SkillMasterDataEffectData, SkillTargetRange, SkillTargetSide, StatusAbnormalityID,
    };
    let status = records[1].quest_main_component(0.0).unwrap().component;
    assert_eq!(status.effect.target_range, SkillTargetRange::All);
    assert_eq!(status.effect.target_side, SkillTargetSide::Enemy);
    let Some(SkillMasterDataEffectData::StatusAbnormality(data)) = status.effect.effect_data else {
        panic!("Expected status effect");
    };
    assert_eq!(data.status_abnormality_id, StatusAbnormalityID::Blindness);
    assert_eq!(data.application_rate, 0.60);
    let revive = parse_published_csv(&skill("FRIEND_ONE_REVIVE", "2", "0")).unwrap();
    let revive = revive[0].quest_main_component(0.0).unwrap().component;
    let Some(SkillMasterDataEffectData::Heal(data)) = revive.effect.effect_data else {
        panic!("Expected revival effect");
    };
    assert!(data.can_heal_incapacitated);
    assert_eq!(data.heal_rate, 0.25);
    let buff = parse_published_csv(&skill("FRIEND_SLASH_BUFF_ATK", "2", "0")).unwrap();
    let buff = buff[0].quest_main_component(0.0).unwrap();
    assert_eq!(buff.component.effect.target_side, SkillTargetSide::Ally);
    assert!(buff.matches_attribute(game_logic::model::CharacterAttribute::Slash));
    assert!(!buff.matches_attribute(game_logic::model::CharacterAttribute::Pierce));
    for invalid in [
        "ENEMY_STATUS_BLIND,DAMAGE_X2,0,0,3",
        "RND_2_5,DAMAGE_X2+DAMAGE_X2,4,0,3",
    ] {
        let input = format!(
            "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n1,,,{invalid},42\n"
        );
        assert!(
            parse_published_csv(&input)
                .err()
                .unwrap()
                .contains("invalid_damage_x2_combination")
        );
    }
}

#[test]
fn unused_skill_levels_preserve_zero_and_blank() {
    for level in ["0", ""] {
        let records = parse_published_csv(&skill("SELF_COUNTER", level, "0")).unwrap();
        assert_eq!(
            records[0].main_effect_level,
            if level.is_empty() { None } else { Some(0) }
        );
    }
}

#[test]
fn special_hit_status_distinguishes_zero_from_absent_probability() {
    use reorsg_client::assets::master_source::AdditionalEffect;
    let input = |effects, probability| {
        format!(
            "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n1,,,RND_1_2,{effects},8,0,{probability},42\n"
        )
    };
    let skills = parse_published_csv(&input("ENEMY_RANDOM_STATUS_INFLICT", "0")).unwrap();
    let values = skills[0].battle_values().unwrap();
    assert_eq!(values.main_value, Some(1.15));
    assert_eq!(
        values.sub_effects,
        [AdditionalEffect::HitStatus {
            probability: Some(0.2)
        }]
    );
    assert!(parse_published_csv(&input("ENEMY_RANDOM_STATUS_INFLICT", "")).is_err());
    assert!(parse_published_csv(&input("ENEMY_RANDOM_STATUS_INFLICT+DAMAGE_X2", "0")).is_err());
    assert!(parse_published_csv(&input("IGNORE_ENEMY_DEF", "0")).is_ok());
    for main in ["FLAT_ENEMY_ONE_ATTACK", "FRIEND_MOST_DAMAGED_HEAL_HP"] {
        let csv = input("IGNORE_ENEMY_DEF", "0").replace("RND_1_2", main);
        let error = parse_published_csv(&csv).err().unwrap();
        assert!(error.contains("IGNORE_ENEMY_DEF_REQUIRES_RATE"));
        assert!(error.contains(&format!("MainEffect={main}")));
    }
}

#[test]
fn ability_source_retains_unspecified_and_checks_new_upper_bounds() {
    let csv = |effect, level| {
        format!(
            "ID,Name,Description,Effect,Condition,EffectLevel,Attribute\n1,Example ability,\"Synthetic, description\",{effect},ALWAYS,{level},\n"
        )
    };
    for level in [0, 1, 7] {
        let records = ability_source::parse(&csv("SELF_BUFF_ATK", level)).unwrap();
        assert_eq!(records[&1].effect_level, level);
        assert_eq!(records[&1].name, "Example ability");
        assert_eq!(records[&1].description, "Synthetic, description");
    }
    assert!(ability_source::parse(&csv("SELF_BUFF_ATK", 8)).is_err());
    for effect in ["SELF_EVADE", "SELF_COUNTER", "SELF_EVADE_COUNTER"] {
        let attacked = |level| csv(effect, level).replace("ALWAYS", "ON_ENEMY_ATTACK");
        assert!(ability_source::parse(&attacked(5)).is_ok());
        assert!(ability_source::parse(&attacked(0)).is_err());
        assert!(ability_source::parse(&attacked(6)).is_err());
        let incoming_damage = csv(effect, 5).replace("ALWAYS", "ON_INCOMING_DAMAGE");
        let Err(error) = ability_source::parse(&incoming_damage) else {
            panic!("an attacked reaction accepted ON_INCOMING_DAMAGE");
        };
        assert!(error.contains(&format!(
            "ID=1, Effect={effect}, Condition=ON_INCOMING_DAMAGE, EffectLevel=5"
        )));
        let knockout = |level| csv(effect, level).replace("ALWAYS", "ON_SELF_KO");
        for level in [0, 1, 2, 3, 4, 5, 6, 7] {
            let parsed = ability_source::parse(&knockout(level));
            if effect == "SELF_COUNTER" && (1..=5).contains(&level) {
                assert_eq!(
                    parsed.unwrap()[&1]
                        .battle_values()
                        .unwrap()
                        .probability_if_required,
                    Some(0.125 * level as f32)
                );
            } else {
                assert!(parsed.is_err());
            }
        }
    }
    use ability_source::Magnitude;
    let records = ability_source::parse(&csv("SELF_BUFF_ATK_DEF", 7)).unwrap();
    let values = records[&1].battle_values().unwrap();
    assert_eq!(
        values.magnitude,
        Some(Magnitude::AttackAndDefense {
            attack: 0.0875,
            defense: 0.0875
        })
    );
    assert_eq!(values.probability_if_required, Some(0.875));
    let records = ability_source::parse(&csv("SELF_BUFF_FLAT_SKILL_DAMAGE", 4)).unwrap();
    assert!(ability_source::parse(&csv("SELF_BUFF_FLAT_SKILL_DAMAGE", 0)).is_err());
    assert!(
        ability_source::parse(
            &csv("SELF_BUFF_FLAT_SKILL_DAMAGE", 4).replace("ALWAYS", "ON_ATTACK")
        )
        .is_err()
    );
    assert_eq!(
        records[&1].battle_values().unwrap().magnitude,
        Some(Magnitude::FixedSkillDamageMultiplier(3.0))
    );
    let records = ability_source::parse(&csv("BUFF_QUEST_GOLD", 1)).unwrap();
    assert!(records[&1].battle_values().is_none());
}
#[test]
fn published_skill_preserves_quoted_display_text() {
    let records = parse_published_csv(concat!(
        "ID,Name,Description,MainEffect,SubEffect,MainEffectLevel,SubEffectLevel,ProbabilityLevel,IconID\n",
        "1,\"Synthetic, skill\",\"Text with \"\"quotes\"\"\",ENEMY_ONE_ATTACK,,1,0,0,42\n",
    )).unwrap();
    assert_eq!(records[0].name, "Synthetic, skill");
    assert_eq!(records[0].description, "Text with \"quotes\"");
}
#[test]
fn formation_display_text_uses_utf16_limits() {
    use reorsg_client::assets::formation_source::parse;
    let csv = |name: &str, description: &str| {
        format!(
            "ID,Name,Description,GridID1,Effect,GridID2,Effect,GridID3,Effect,GridID4,Effect,GridID5,Effect\n1,{name},{description},1,NONE,,,,,,,,\n"
        )
    };
    let name = "😀".repeat(10);
    let description = "😀".repeat(128);
    let catalog = parse(&csv(&name, &description)).unwrap();
    assert_eq!(catalog[&1].name, name);
    assert_eq!(catalog[&1].description, description);
    assert!(parse(&csv("", "")).is_err());
    assert!(parse(&csv(&format!("{name}x"), "")).is_err());
    assert!(parse(&csv(&name, &format!("{description}x"))).is_err());
}
