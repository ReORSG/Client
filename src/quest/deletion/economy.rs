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
fn applied(state: &Value) -> Result<BTreeSet<u64>, &'static str> {
    let values = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    values
        .iter()
        .map(|v| positive_safe_u64(v).ok_or("Invalid applied Run ID"))
        .collect()
}
pub(super) fn apply_economy(
    state: &mut Value,
    selected: &BTreeSet<String>,
    items: &BTreeSet<u32>,
) -> Result<(), &'static str> {
    crate::quest::storage::quest_clear_flags(state)?;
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
        let owned = state["owned_characters"]
            .as_array()
            .filter(|a| a.len() == OWNERSHIP_LIMIT as usize)
            .ok_or("Invalid ownership snapshot")?;
        let mut ids = BTreeSet::new();
        let empty = crate::quest::storage::empty_owned_slot();
        for item in owned.iter().filter(|item| **item != empty) {
            let id =
                positive_safe_u64(&item["owned_instance_id"]).ok_or("Invalid owned instance")?;
            if item.as_object().is_none_or(|record| record.len() != 2)
                || item["character_id"]
                    .as_u64()
                    .is_none_or(|v| v == 0 || v >= u64::from(u32::MAX))
                || !ids.insert(id)
            {
                return Err("Invalid owned character");
            }
        }
        if !ids.is_empty() {
            state["owned_characters"] = json!(vec![
                crate::quest::storage::empty_owned_slot();
                OWNERSHIP_LIMIT as usize
            ]);
            bump(state, "inventory_revision")?;
        }
    }
    if selected.contains("history") {
        let mut ids = applied(state)?;
        for result in state["results"]
            .as_object()
            .ok_or("Invalid reward history")?
            .values()
        {
            if result["reward_applied"] != true || result["reward_receipt_acknowledged"] != true {
                return Err("Unconfirmed reward history");
            }
            ids.insert(positive_safe_u64(&result["quest_run_id"]).ok_or("Invalid result Run ID")?);
        }
        state["applied_runs"] = json!(ids);
        state["results"] = json!({});
    }
    Ok(())
}
