use reorsg_client::assets::tactics_source::parse;

fn csv(row: &str) -> String {
    format!(
        "ID,Name,Description,TP,Target,LimitType,Limit,Effect,EffectLevel,Talent,IconID\n{row},42\n"
    )
}
#[test]
fn compounds_keep_explicit_levels_and_count_max_is_finite() {
    let records = parse(&csv(
        "1,Example tactic,\"Synthetic, description\",100,SELF|SELF|SELF,Count,4294967295,BLOCK_SURPRISE|BUFF_ATK|EVADE_CHANCE,0|7|5,1",
    ))
    .unwrap();
    let record = &records[&1];
    assert_eq!(record.name, "Example tactic");
    assert_eq!(record.description, "Synthetic, description");
    assert_eq!(record.limit, u32::MAX);
    assert!(record.duration_seconds.is_none());
    assert_eq!(record.effects[0].level, 0);
    assert_eq!(record.effects[1].level, 7);
    assert_eq!(record.effects[2].level, 5);
    assert!(record.talent);
}
#[test]
fn duration_and_tp_boundaries_are_checked_without_inventing_runtime_values() {
    assert_eq!(
        parse(&csv("1,,,0,PARTY_ALL,Time,5,BUFF_ATK_DEF,7,0")).unwrap()[&1].duration_seconds,
        Some(300)
    );
    for row in [
        "1,,,1,SELF|SELF,Count,1,BUFF_ATK|BUFF_ATK,|1,0",
        "1,,,1,SELF|SELF,Count,1,BUFF_ATK|BUFF_ATK,1|,0",
        "1,,,1,SELF|SELF|SELF,Count,1,BUFF_ATK|BUFF_ATK|BUFF_ATK,1||1,0",
        "1,,,101,SELF,Count,1,BUFF_ATK,0,0",
        "1,,,1,SELF,Count,0,BUFF_ATK,0,0",
        "1,,,1,SELF,Time,4294967295,BUFF_ATK,0,0",
        "1,,,1,SELF,Count,1,EVADE_CHANCE,6,0",
        "1,,,1,SELF|SELF,Count,1,BUFF_ATK,0,0",
        "1,,,1,SELF,,0,UNKNOWN,,0",
    ] {
        assert!(parse(&csv(row)).is_err(), "{row}");
    }
}
