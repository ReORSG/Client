use serde_json::{Value, json};

const READ_METHODS: &[&str] = &[
    "GetAdditionalAuthorizationConfig",
    "GetGuildBattleStatus",
    "GetGuildFacilityUpgradeCost",
    "SearchGuilds",
    "SearchPlayers",
    "ListGuildJoinApplications",
    "ListGuildInvitations",
    "GetGuildDetail",
    "GetMyGuildBattle",
    "GetGuildBattleResult",
    "GetArenaParty",
    "GetGuildBattleParty",
    "ListMyGuildBattleReplays",
    "GetMyGuildBattleReplay",
    "GetInitialGuildStatus",
    "GetPlayerProfile",
    "ListNotifications",
    "ListFriends",
];

const CHANGE_METHODS: &[&str] = &[
    "CreateGuild",
    "UpdateGuildLeadership",
    "ApplyGuildJoin",
    "ApproveGuildJoinApplication",
    "SendGuildInvitation",
    "AcceptGuildInvitation",
    "LeaveGuild",
    "UpdateArenaParty",
    "StartArenaBattle",
    "UpdateGuildBattleParty",
    "JoinGuildBattle",
    "GuildBattleSortie",
    "UseTactics",
    "UseItem",
    "UseTavernRecovery",
    "StartHeal",
    "CancelHeal",
    "CompleteHeal",
    "StartRevive",
    "CancelRevive",
    "CompleteRevive",
    "ExchangeAuthorizationCode",
    "UpgradeGuildFacility",
    "UpdateGuildBattleStartTimes",
    "SendFriendRequest",
    "RespondFriendRequest",
    "RemoveFriend",
];

const ORIGIN_METHODS: &[&str] = &[
    "CreateAccount",
    "Login",
    "RefreshAccessToken",
    "Logout",
    "IssueAuthorizationCode",
];

// Unknown RPCs remain disabled until their transport policy is explicitly assigned.
pub fn public_method(method: &str) -> Result<Value, &'static str> {
    let stream = method == "SubscribeGuildBattleUpdates";
    let mutating = CHANGE_METHODS.contains(&method);
    let origin = ORIGIN_METHODS.contains(&method);
    if !READ_METHODS.contains(&method) && !mutating && !origin && !stream {
        return Err("unknown_public_method");
    }
    let (request, response) = match method {
        "StartArenaBattle" => (
            "ArenaBattleRequest".to_owned(),
            Some("ArenaBattleResponse".to_owned()),
        ),
        "JoinGuildBattle" => (
            "JoinGuildBattleRequest".to_owned(),
            Some("GuildBattleJoinResponse".to_owned()),
        ),
        "SubscribeGuildBattleUpdates" => (
            "SubscribeGuildBattleUpdatesRequest".to_owned(),
            Some("GuildBattleScoreUpdate".to_owned()),
        ),
        "GuildBattleSortie" => ("GuildBattleSortieRequest".to_owned(), None),
        _ => (
            format!("{method}Request"),
            Some(format!("{method}Response")),
        ),
    };
    let auth = if origin {
        "origin"
    } else if matches!(
        method,
        "GetAdditionalAuthorizationConfig" | "ExchangeAuthorizationCode"
    ) {
        "public"
    } else {
        "bearer"
    };
    Ok(
        json!({"request":request,"response":response,"auth":auth,"mutating":mutating,"stream":stream}),
    )
}
