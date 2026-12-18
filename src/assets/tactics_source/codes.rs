pub(super) fn target(code: &str) -> bool {
    if [
        "SELF",
        "PARTY_ALL",
        "GUILD_ALL",
        "GUILD_OTHERS",
        "ENEMY_GUILD_ALL",
        "ENEMY_UNITS",
        "OWN_CASTLE",
        "ENEMY_CASTLE",
    ]
    .contains(&code)
    {
        return true;
    }
    ["ALLY_ALIVE_", "ALLY_KO_"].iter().any(|prefix| {
        code.strip_prefix(prefix)
            .is_some_and(|s| ["ALL", "SLASH", "STRIKE", "PIERCE", "RANGED"].contains(&s))
    })
}
pub(super) fn effect(code: &str) -> bool {
    let code = [
        "ON_ENEMY_WIPE_",
        "ON_KIRIBAN_CB_",
        "ON_CB_",
        "ON_DEFENSE_",
        "ON_BATTLE_",
        "SCALE_ATTACK_COUNT_",
    ]
    .iter()
    .find_map(|prefix| code.strip_prefix(prefix))
    .unwrap_or(code);
    if [
        "BLOCK_SURPRISE",
        "BLOCK_FIRST_NORMAL_ATK",
        "EVADE_CHANCE",
        "RECOVER_HP",
        "RECOVER_BP",
        "RECOVER_TP",
        "RECOVER_BP_FIXED_20",
        "RECOVER_BP_FIXED_30",
        "RECOVER_BP_FIXED_40",
        "RECOVER_HP_FULL_CHANCE",
        "REVIVE_CHANCE",
        "REVIVE_ALL_ON_PARTY_WIPE_CHANCE",
        "RESERVE_TACTICS",
    ]
    .contains(&code)
    {
        return true;
    }
    code.strip_prefix("BUFF_")
        .or_else(|| code.strip_prefix("DEBUFF_"))
        .is_some_and(|name| {
            [
                "ATK",
                "DEF",
                "ATK_DEF",
                "SPEED",
                "SKILL_RATE",
                "MAX_TP",
                "TP",
                "POINTS",
                "BATTLE_SCORE",
                "GUILD_SCORE",
                "GUILD_BATTLE_SCORE",
                "SURPRISE_RATE",
                "SURPRISE_CB_RATE",
                "SURPRISE_CB_POINTS",
                "CASTLE_LV",
                "KIRIBAN_CB_CAP",
                "BEING_TARGETED_RATE",
                "HATE",
            ]
            .contains(&name)
        })
}
