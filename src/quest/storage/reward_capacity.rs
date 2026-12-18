use super::{MAX_SAFE, episode_points, episode_reward_increment, integer};
use serde_json::{Value, json};

const REQUIRED_OFFLINE_ITEM_IDS: std::ops::RangeInclusive<u64> = 1..=4;

pub(super) fn amount_shortage(before: u64, increase: u64) -> u64 {
    // Required extra capacity = max(0, current amount + increase - capacity limit).
    (before + increase).saturating_sub(MAX_SAFE)
}

pub(super) fn offline_balance(state: &Value, id: u64, key: &str) -> Result<u64, &'static str> {
    match state["balances"].get(key) {
        Some(value) => integer(value).ok_or("Offline balance is invalid"),
        None if id > *REQUIRED_OFFLINE_ITEM_IDS.end() => Ok(0),
        None => Err("Required offline balance is missing"),
    }
}

pub(super) fn validate_saved_balances(state: &Value) -> Result<(), &'static str> {
    let invalid = "Offline balance is invalid";
    let balances = state["balances"].as_object().ok_or(invalid)?;
    if balances.iter().any(|(key, value)| {
        !crate::serialization::json::canonical_u32(key).is_ok_and(|id| id > 0)
            || integer(value).is_none()
    }) {
        return Err(invalid);
    }
    if crate::quest::progress::has_progress_fields(state)
        && REQUIRED_OFFLINE_ITEM_IDS
            .into_iter()
            .any(|id| !balances.contains_key(&id.to_string()))
    {
        return Err("Required offline balance is missing");
    }
    Ok(())
}

pub(super) fn reward_capacity_failure(
    state: &Value,
    bounds: &Value,
) -> Result<Option<Value>, String> {
    validate_saved_balances(state)?;
    let revision = integer(&state["offline_balance_revision"]).ok_or("Invalid balance revision")?;
    if revision >= MAX_SAFE {
        return Ok(Some(json!({"reason":"revision_limit"})));
    }
    let items = bounds["item_amounts"]
        .as_object()
        .ok_or("Quest報酬の上界がありません")?;
    for (key, amount) in items {
        let id = crate::serialization::json::canonical_u32(key)?;
        if id == 0 {
            return Err("Invalid reward Item ID".into());
        }
        let amount = integer(amount).ok_or("不正なQuest報酬の上界です")?;
        let before = offline_balance(state, u64::from(id), key)?;
        let missing = amount_shortage(before, amount);
        if missing > 0 {
            return Ok(Some(
                json!({"reason":"item_limit","id":id,"additional_capacity":missing}),
            ));
        }
    }
    let episode = episode_points(&bounds["episode_pt_by_character_id"])?;
    if episode.is_empty() {
        return Err("Quest編成のEpisode Pt上界がありません".into());
    }
    let saved = episode_points(&state["episode_pt_by_character_id"])?;
    for (id, amount) in episode {
        let amount = integer(amount).ok_or("不正なEpisode Pt上界です")?;
        let before = saved.get(id).and_then(integer).unwrap_or(0);
        let missing = amount_shortage(before, episode_reward_increment(before, amount));
        if missing > 0 {
            let id = crate::serialization::json::canonical_u32(id)?;
            return Ok(Some(
                json!({"reason":"episode_limit","id":id,"additional_capacity":missing}),
            ));
        }
    }
    Ok(None)
}
