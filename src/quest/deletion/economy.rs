use super::counter;
use crate::assets::gacha_source::OWNERSHIP_LIMIT;
use crate::serialization::value::{positive_safe_u64, safe_u64};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn currency_id(category: &str) -> Option<u32> {
    crate::serialization::json::canonical_u32(category.strip_prefix("currency:")?)
        .ok()
        .filter(|id| *id > 0)
}

pub(super) fn selected_items(
    state: &Value,
    selected: &BTreeSet<String>,
    master_ids: &Value,
) -> Result<BTreeSet<u32>, &'static str> {
    if !selected.iter().any(|name| name.starts_with("currency:")) {
        return Ok(BTreeSet::new());
    }
    let mut known: BTreeSet<_> = (1..=4).collect();
    if let Some(ids) = master_ids.as_array() {
        for id in ids {
            known.insert(
                id.as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .filter(|id| *id > 0)
                    .ok_or("Invalid Item Master ID")?,
            );
        }
    } else if !master_ids.is_null() {
        return Err("Invalid Item Master IDs");
    }
    for id in state["balances"]
        .as_object()
        .ok_or("Invalid Item balances")?
        .keys()
    {
        known.insert(
            crate::serialization::json::canonical_u32(id)
                .ok()
                .filter(|id| *id > 0)
                .ok_or("Invalid saved Item ID")?,
        );
    }
    let chosen: BTreeSet<_> = selected
        .iter()
        .filter_map(|name| currency_id(name))
        .collect();
    if !chosen.is_subset(&known) {
        return Err("Unknown Item selected");
    }
    Ok(if selected.contains("currency:all") {
        known
    } else {
        chosen
    })
}
fn bump(state: &mut Value, key: &str) -> Result<(), &'static str> {
    // Each committed change advances its revision once; retries use the persisted journal instead.
    state[key] = json!(counter(&state[key])? + 1);
    Ok(())
}
fn applied(state: &Value, next_run: u64) -> Result<BTreeSet<u64>, &'static str> {
    let values = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    let mut ids = BTreeSet::new();
    for value in values {
        let id = positive_safe_u64(value)
            .filter(|&id| id < next_run)
            .ok_or("Invalid applied Run ID")?;
        if !ids.insert(id) {
            return Err("Duplicate Run ID in applied reward ledger");
        }
    }
    Ok(ids)
}

pub(super) fn validate_reward_history(state: &Value) -> Result<(), &'static str> {
    let next_run = positive_safe_u64(&state["next_run_id"]).ok_or("Invalid Quest Run counter")?;
    let ids = applied(state, next_run)?;
    let clear_flags = crate::quest::storage::quest_clear_flags(state)?;
    for (key, result) in state["results"]
        .as_object()
        .ok_or("Invalid reward history")?
    {
        let run = positive_safe_u64(&result["quest_run_id"])
            .filter(|&id| id < next_run && key == &id.to_string())
            .ok_or("Invalid result Run ID")?;
        if result["outcome"] == "defeat" {
            if result["result_finalized"] != true
                || result["reward_applied"] == true
                || result["reward_receipt_acknowledged"] == true
                || ids.contains(&run)
            {
                return Err("Invalid saved Quest defeat");
            }
            continue;
        }
        if result["reward_applied"] != true || result["reward_receipt_acknowledged"] != true {
            return Err("Confirm pending Quest rewards before deletion");
        }
        if result
            .get("result_finalized")
            .is_some_and(|value| *value != true)
            || !ids.contains(&run)
        {
            return Err("Quest result does not match the applied Run ledger");
        }
        if result.get("quest_id").is_some() || result["result_finalized"] == true {
            let quest_id = result["quest_id"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .ok_or("Invalid Quest ID in confirmed history")?;
            if !clear_flags.contains_key(&format!("{quest_id}.json")) {
                return Err("Applied Quest reward is missing its clear flag");
            }
        }
    }
    Ok(())
}

pub(super) fn apply_economy(
    state: &mut Value,
    selected: &BTreeSet<String>,
    items: &BTreeSet<u32>,
) -> Result<(), &'static str> {
    crate::quest::storage::quest_clear_flags(state)?;
    crate::quest::storage::story_read_flags(state)?;
    if selected.contains("ownership") && crate::quest::progress::has_progress_fields(state) {
        return Err(
            "初期キャラクターと編成を再作成する処理が利用できないため、所持の全削除を実行できません。",
        );
    }
    let mut balance_changed = false;
    for &id in items {
        let key = id.to_string();
        let value = match state["balances"].get(&key) {
            Some(value) => safe_u64(value).ok_or("Invalid selected balance")?,
            None if id > 4 => 0,
            None => return Err("Invalid selected balance"),
        };
        balance_changed |= value != 0;
        if id <= 4 || value != 0 {
            state["balances"][key] = json!(0);
        }
    }
    if selected.contains("episode") {
        let points = state["episode_pt_by_character_id"]
            .as_object()
            .ok_or("Invalid Episode Pt")?;
        if points.iter().any(|(id, v)| {
            crate::serialization::json::canonical_u32(id).is_err() || safe_u64(v).is_none()
        }) {
            return Err("Invalid Episode Pt entry");
        }
        balance_changed |= !points.is_empty();
        state["episode_pt_by_character_id"] = json!({});
    }
    if balance_changed {
        bump(state, "offline_balance_revision")?;
    }
    if selected.contains("ownership") {
        state["owned_sale_locks"] = json!({});
        let owned = crate::quest::storage::owned_inventory(state)?
            .as_array()
            .unwrap();
        if owned.iter().any(|item| item["owned_instance_id"] != 0) {
            state["owned_characters"] = json!(vec![
                crate::quest::storage::empty_owned_slot();
                OWNERSHIP_LIMIT as usize
            ]);
            bump(state, "inventory_revision")?;
        }
    }
    if selected.contains("history") {
        state["results"] = json!({});
    }
    Ok(())
}
