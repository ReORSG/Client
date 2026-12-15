use super::{count, economy_inventory, pending};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

const RANKS: [&str; 5] = [
    "NORMAL",
    "RARE",
    "SUPER RARE",
    "SUPER SUPER RARE",
    "ULTRA RARE",
];

pub(super) fn auto_sale_lock_rank(state: &Value) -> Result<&Value, &'static str> {
    state
        .get("auto_sale_lock_min_rank")
        .filter(|rank| rank.is_null() || rank.as_str().is_some_and(|rank| RANKS.contains(&rank)))
        .ok_or("売却自動ロックの設定が不正です。")
}

pub(super) fn set_auto_sale_lock_rank(
    state: &mut Value,
    target: &Value,
    expected: &Value,
) -> Result<Value, &'static str> {
    if pending(state)? || auto_sale_lock_rank(state)? != expected {
        return Err("売却自動ロックの設定が変更されています。");
    }
    if !target.is_null() && !target.as_str().is_some_and(|rank| RANKS.contains(&rank)) {
        return Err("売却自動ロックのランクが不正です。");
    }
    state["auto_sale_lock_min_rank"] = target.clone();
    Ok(target.clone())
}

pub(in crate::quest) fn auto_sale_lock_threshold(
    state: &Value,
) -> Result<Option<u8>, &'static str> {
    Ok(auto_sale_lock_rank(state)?.as_str().and_then(|rank| {
        RANKS
            .iter()
            .position(|value| *value == rank)
            .map(|rank| rank as u8)
    }))
}

pub(crate) fn owned_sale_locks<'a>(
    state: &'a Value,
    inventory: &Value,
) -> Result<&'a Map<String, Value>, &'static str> {
    let invalid = "売却ロックの保存データが不正です。";
    let locks = state["owned_sale_locks"].as_object().ok_or(invalid)?;
    if locks.is_empty() {
        return Ok(locks);
    }
    let ids: BTreeSet<_> = inventory
        .as_array()
        .ok_or(invalid)?
        .iter()
        .filter_map(|slot| count(&slot["owned_instance_id"]))
        .collect();
    for (key, locked) in locks {
        let id = crate::serialization::json::canonical_positive_safe_u64(key).ok_or(invalid)?;
        if *locked != true || !ids.contains(&id) {
            return Err(invalid);
        }
    }
    Ok(locks)
}

pub(super) fn set_owned_sale_locks(
    state: &mut Value,
    selections: &Value,
    target: &Value,
    expected_revision: &Value,
) -> Result<Value, &'static str> {
    let invalid = "売却ロックの操作対象を確認できません。";
    if pending(state)? || expected_revision != &state["inventory_revision"] {
        return Err("所持状態が変更されています。最新の一覧を読み込んでください。");
    }
    let revision = crate::serialization::value::incrementable_safe_u64(expected_revision)
        .ok_or("所持データの世代が上限に達しています。")?;
    let target = target.as_bool().ok_or(invalid)?;
    let owned = economy_inventory(state)?;
    let mut locks = owned_sale_locks(state, owned)?.clone();
    let inventory = owned
        .as_array()
        .ok_or(invalid)?
        .iter()
        .filter_map(|slot| count(&slot["owned_instance_id"]).map(|id| (id, &slot["character_id"])))
        .collect::<BTreeMap<_, _>>();
    let mut ids = std::collections::BTreeSet::new();
    let selections = selections
        .as_array()
        .filter(|entries| !entries.is_empty())
        .ok_or(invalid)?;
    for selected in selections {
        let id = count(&selected["owned_instance_id"]).ok_or(invalid)?;
        let key = id.to_string();
        if !ids.insert(id)
            || inventory.get(&id).copied() != Some(&selected["character_id"])
            || selected["locked"].as_bool() != Some(locks.contains_key(&key))
        {
            return Err(invalid);
        }
        if target {
            locks.insert(key, json!(true));
        } else {
            locks.remove(&key);
        }
    }
    state["owned_sale_locks"] = json!(locks);
    // Advance the inventory revision once for the entire lock change.
    state["inventory_revision"] = json!(revision + 1);
    Ok(json!({"locked":target,"inventory_revision":revision + 1}))
}
