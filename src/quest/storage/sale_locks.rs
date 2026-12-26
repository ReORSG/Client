use super::{count, economy_inventory, pending};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

use crate::serialization::value::incrementable_safe_u64;

const RANKS: [&str; 5] = [
    "NORMAL",
    "RARE",
    "SUPER RARE",
    "SUPER SUPER RARE",
    "ULTRA RARE",
];

const BASE_SALE_GOLD: [u64; RANKS.len()] = [100, 500, 1_000, 5_000, 10_000];
const SALE_GOLD_PER_LEVEL: u64 = 10;

pub(crate) fn prepare_owned_sale(
    state: &Value,
    placement: &super::super::party_storage::SavedPlacementCollection,
    selections: &Value,
    ranks: &Value,
    sources: &crate::assets::game_assets::Sources,
) -> Result<Value, String> {
    use super::super::reward_totals::GOLD_ITEM_ID;
    let invalid = "売却対象を確認できません。";
    if pending(state)?
        || [
            "quest_entry_pending",
            "story_viewing_pending",
            "quest_party_edit_pending",
            "story_defeat_decline_pending",
            "initial_party_pending",
        ]
        .iter()
        .any(|key| !state[*key].is_null())
    {
        return Err("進行中の操作を完了してください。".into());
    }
    let inventory = economy_inventory(state)?;
    let locks = owned_sale_locks(state, inventory)?;
    let rows = inventory.as_array().ok_or(invalid)?;
    let owned: BTreeMap<_, _> = rows
        .iter()
        .enumerate()
        .filter_map(|(index, row)| count(&row["owned_instance_id"]).map(|id| (id, (index, row))))
        .collect();
    let protected = protected_sale_instances(state, placement, &owned)?;
    let selected = selections
        .as_array()
        .filter(|rows| !rows.is_empty())
        .ok_or(invalid)?;
    let mut ids = BTreeSet::new();
    let mut gold = 0u64;
    for selection in selected {
        let id = count(&selection["owned_instance_id"]).ok_or(invalid)?;
        let (_, row) = owned.get(&id).ok_or(invalid)?;
        let character = row["character_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or(invalid)?;
        if !ids.insert(id)
            || selection["character_id"] != row["character_id"]
            || protected.contains(&id)
            || locks.contains_key(&id.to_string())
            || sources
                .characters
                .get(&character)
                .is_none_or(|entry| entry.bp == 0)
        {
            return Err("売却できない個体が含まれています。".into());
        }
        let base = ranks[character.to_string()]
            .as_u64()
            .and_then(|rank| usize::try_from(rank).ok())
            .and_then(|rank| BASE_SALE_GOLD.get(rank))
            .ok_or("正式rankを確認できません。")?;
        // Sale proceeds = sum(base price by rank + level × 10).
        gold = gold
            .checked_add(base + row["level"].as_u64().ok_or(invalid)? * SALE_GOLD_PER_LEVEL)
            .ok_or(invalid)?;
    }
    if ids.len() >= owned.len() {
        return Err(invalid.into());
    }
    let gold_key = GOLD_ITEM_ID.to_string();
    let balance = state["balances"][&gold_key]
        .as_u64()
        .and_then(|value| value.checked_add(gold))
        .filter(|value| *value <= super::MAX_SAFE)
        .ok_or("Gold残高の上限です。")?;
    let next_revision = |key: &str| {
        incrementable_safe_u64(&state[key])
            .map(|value| value + 1)
            .ok_or("保存世代の上限です。")
    };
    let mut after = state.clone();
    for id in &ids {
        after["owned_characters"][owned[id].0] = super::empty_owned_slot();
        after["owned_unit_settings"]
            .as_object_mut()
            .unwrap()
            .remove(&id.to_string());
        after["owned_sale_locks"]
            .as_object_mut()
            .unwrap()
            .remove(&id.to_string());
    }
    after["balances"][&gold_key] = json!(balance);
    for key in [
        "inventory_revision",
        "offline_balance_revision",
        "owned_unit_settings_revision",
    ] {
        after[key] = json!(next_revision(key)?);
    }
    let quote = json!({"selections":selections,"ranks":ranks,"gold":gold,"inventory_revision":state["inventory_revision"],
        "balance_revision":state["offline_balance_revision"],"settings_revision":state["owned_unit_settings_revision"],"party_revision":placement.revision});
    Ok(json!({"quote":quote,"state":after}))
}

fn protected_sale_instances(
    state: &Value,
    placement: &super::super::party_storage::SavedPlacementCollection,
    owned: &BTreeMap<u64, (usize, &Value)>,
) -> Result<BTreeSet<u64>, String> {
    use super::super::{party_storage, progress::ProgressStatus};
    let settings = party_storage::owned_unit_settings(state)?;
    let progress = ProgressStatus::from_economy(state)?;
    let leader = progress.leader.ok_or("リーダーを確認できません。")?;
    let helper = progress.quest_helper.ok_or("助っ人を確認できません。")?;
    let mut protected = BTreeSet::from([leader.owned_instance_id, helper.owned_instance_id]);
    for member in placement.parties.iter().flat_map(|party| &party.members) {
        if owned
            .get(&member.owned_instance_id)
            .is_none_or(|(_, row)| row["character_id"] != member.character_id)
        {
            return Err("編成の所持参照が一致しません。".into());
        }
        protected.insert(member.owned_instance_id);
    }
    protected.extend(
        settings
            .values()
            .flat_map(|entry| entry.follower_owned_instance_ids),
    );
    Ok(protected)
}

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
