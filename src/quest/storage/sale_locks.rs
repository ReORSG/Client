use super::{count, economy_inventory, pending};
use serde_json::{Value, json};
use std::collections::BTreeMap;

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
    let inventory = economy_inventory(state)?
        .as_array()
        .ok_or(invalid)?
        .iter()
        .filter_map(|slot| count(&slot["owned_instance_id"]).map(|id| (id, &slot["character_id"])))
        .collect::<BTreeMap<_, _>>();
    let mut locks = state["owned_sale_locks"]
        .as_object()
        .ok_or(invalid)?
        .clone();
    for (key, locked) in &locks {
        let id = crate::serialization::json::canonical_positive_safe_u64(key).ok_or(invalid)?;
        if *locked != true || !inventory.contains_key(&id) {
            return Err(invalid);
        }
    }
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
