use reorsg_client::api::method_policy::public_method;
use serde_json::json;

#[test]
fn policies_preserve_authentication_and_wire_aliases() {
    assert_eq!(public_method("Login").unwrap()["auth"], "origin");
    assert_eq!(
        public_method("ExchangeAuthorizationCode").unwrap()["auth"],
        "public"
    );
    assert_eq!(public_method("GetArenaParty").unwrap()["mutating"], false);
    assert_eq!(
        public_method("StartArenaBattle").unwrap()["request"],
        "ArenaBattleRequest"
    );
    assert_eq!(
        public_method("GuildBattleSortie").unwrap()["response"],
        json!(null)
    );
    let stream = public_method("SubscribeGuildBattleUpdates").unwrap();
    assert_eq!(stream["stream"], true);
    assert_eq!(stream["auth"], "bearer");
    assert_eq!(stream["response"], "GuildBattleScoreUpdate");
    for unknown in ["", "toString", "NewRpc", "getArenaParty"] {
        assert_eq!(public_method(unknown), Err("unknown_public_method"));
    }
}
