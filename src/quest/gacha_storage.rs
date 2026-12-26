use super::data::U64Decimal;
use crate::assets::gacha_source::Currency;
use crate::serialization::value::{
    MAX_SAFE_INTEGER, incrementable_safe_u64, positive_safe_u64, safe_u64,
};
use serde::Deserialize;
use serde_json::{Value, json};

mod receipts;
mod transactions;

pub(super) use receipts::{history, latest_receipt, receipt};
use receipts::{valid_table_origin, validate_receipt};
pub(super) use transactions::{
    commit_quoted, economy_snapshot, inventory, inventory_quote, receipt_snapshot,
};

const CURRENCY_SHORTAGE: &str = "Insufficient Gacha currency";
const INVENTORY_SHORTAGE: &str = "Insufficient Gacha inventory slots";
const PENDING_REWARD: &str = "先にQuestの報酬を確認してください";
#[cfg(target_arch = "wasm32")]
pub(crate) const CATALOG_QUOTE_CHANGED: &str = "確認した抽選条件が変わりました。";
const QUOTE_CHANGED: &str = "ガチャの消費条件が変わりました。";

#[cfg(target_arch = "wasm32")]
pub(crate) fn error_code(error: &str) -> Option<&'static str> {
    match error {
        CURRENCY_SHORTAGE => Some("GACHA_CURRENCY_INSUFFICIENT"),
        INVENTORY_SHORTAGE => Some("GACHA_INVENTORY_FULL"),
        PENDING_REWARD => Some("GACHA_QUEST_REWARD_PENDING"),
        QUOTE_CHANGED | CATALOG_QUOTE_CHANGED => Some("GACHA_QUOTE_CHANGED"),
        _ => None,
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn catalog_quote_capacity(input: &Value) -> Result<Value, &'static str> {
    let quote = &input[0];
    if quote["capacity"].is_null()
        || quote["capacity"] == false
        || quote["capacity"] == 0
        || quote["capacity"] == ""
        || quote["revision"] != input[1]
        || quote["kind"] != input[2]
        || quote["id"] != input[3]
        || quote["draws"] != input[4]
    {
        return Err(CATALOG_QUOTE_CHANGED);
    }
    Ok(quote["capacity"].clone())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DrawCommit {
    operation_id: u64,
    currency: Currency,
    time_us: U64Decimal,
    seed: U64Decimal,
    player_id: U64Decimal,
    gacha_id: u32,
    manifest_sha256: String,
    game_assets_commit: String,
    table_path: String,
    table_sha256: String,
    character_ids: Vec<u32>,
    #[serde(default)]
    verified_ranks: std::collections::BTreeMap<u32, u8>,
}

struct DrawCapacity {
    item: String,
    cost: u32,
    available: u64,
    balance: u64,
    free_slots: usize,
    free: Vec<usize>,
}

fn capacity(
    state: &Value,
    inventory: &Value,
    currency: Currency,
    draws: u32,
) -> Result<DrawCapacity, &'static str> {
    let (item, cost) = currency
        .cost(draws)
        .map_err(|_| "Invalid Gacha draw count")?;
    let item = item.to_string();
    // The post-draw balance is the committed balance minus the full operation cost.
    let available = state["balances"][&item].as_u64().ok_or(CURRENCY_SHORTAGE)?;
    if currency == Currency::KnightPoint && Currency::knight_point_draws(available) != draws {
        return Err(QUOTE_CHANGED);
    }
    let balance = available
        .checked_sub(u64::from(cost))
        .ok_or(CURRENCY_SHORTAGE)?;
    let mut free_indices = inventory
        .as_array()
        .ok_or("Invalid Gacha inventory")?
        .iter()
        .enumerate()
        .filter_map(|(index, item)| (item["owned_instance_id"] == 0).then_some(index));
    let free: Vec<_> = free_indices.by_ref().take(draws as usize).collect();
    if free.len() < draws as usize {
        return Err(INVENTORY_SHORTAGE);
    }
    // Total free slots = slots selected for this draw + remaining free slots.
    let free_slots = free.len() + free_indices.count();
    Ok(DrawCapacity {
        item,
        cost,
        available,
        balance,
        free_slots,
        free,
    })
}

pub(super) fn preflight(state: &Value, args: &Value) -> Result<Value, &'static str> {
    if super::storage::pending(state)? {
        return Err(PENDING_REWARD);
    }
    preflight_with_inventory(state, args, || super::storage::economy_inventory(state))
}

fn preflight_with_inventory<'a>(
    state: &Value,
    args: &Value,
    inventory: impl FnOnce() -> Result<&'a Value, &'static str>,
) -> Result<Value, &'static str> {
    let currency = serde_json::from_value(args[0].clone()).map_err(|_| "Invalid Gacha currency")?;
    let draws = args[1]
        .as_u64()
        .and_then(|draws| u32::try_from(draws).ok())
        .ok_or("Invalid Gacha draw count")?;
    let capacity = capacity(state, inventory()?, currency, draws)?;
    advance(&state["offline_balance_revision"]).map_err(|_| "Gacha balance revision exhausted")?;
    advance(&state["inventory_revision"]).map_err(|_| "Gacha inventory revision exhausted")?;
    if args[3].is_null() {
        next_id(state, "next_gacha_operation_id")?.ok_or("Gacha operation IDs exhausted")?;
    } else if !issued(state, args[3].as_u64().unwrap_or_default())? {
        return Err("Gacha operation was not issued");
    }
    owned_ids(state, draws)?;
    let quote = json!({"currency_item":capacity.item,"cost":capacity.cost,
        "balance":capacity.available,"free_slots":capacity.free_slots,
        "balance_revision":state["offline_balance_revision"],"inventory_revision":state["inventory_revision"]});
    if !args[2].is_null() && args[2] != quote {
        return Err(QUOTE_CHANGED);
    }
    Ok(quote)
}

pub(super) fn stored_time(value: &Value) -> Result<u64, &'static str> {
    if let Some(value) = safe_u64(value) {
        return Ok(value);
    }
    serde_json::from_value::<U64Decimal>(value.clone())
        .map(|value| value.0)
        .map_err(|_| "Invalid saved Gacha time")
}

pub(super) fn next_time(state: &Value, milliseconds: &Value) -> Result<Value, &'static str> {
    let milliseconds = milliseconds.as_f64().ok_or("Invalid Gacha clock")?;
    // Observed epoch microseconds = floor(epoch milliseconds × 1,000).
    let observed = (milliseconds * 1_000.0).floor();
    if milliseconds < 0.0 || !(0.0..=MAX_SAFE_INTEGER as f64).contains(&observed) {
        return Err("Invalid Gacha clock");
    }
    let previous = stored_time(&state["last_gacha_time_us"])?;
    // The committed clock advances even when two observations are equal or the clock goes backward.
    let next = previous
        .checked_add(1)
        .ok_or("Gacha clock exhausted")?
        .max(observed as u64);
    Ok(json!(U64Decimal(next)))
}

pub(super) fn player_id(player: &Value) -> Result<U64Decimal, &'static str> {
    let player = U64Decimal::deserialize(player).map_err(|_| "Invalid offline draw PlayerID")?;
    if player.0 == u64::MAX {
        return Err("Invalid offline draw PlayerID");
    }
    Ok(player)
}

pub(crate) fn seed(time: &Value, player: &Value) -> Result<Value, &'static str> {
    let time = U64Decimal::deserialize(time).map_err(|_| "Invalid offline draw time")?;
    let player = player_id(player)?;
    // Draw seed = accepted epoch microseconds XOR the captured PlayerID.
    Ok(json!(U64Decimal(time.0 ^ player.0)))
}

fn advance(current: &Value) -> Result<u64, &'static str> {
    // The next ID or revision is the last stored counter plus one.
    incrementable_safe_u64(current)
        .map(|value| value + 1)
        .ok_or("Gacha counter exhausted")
}

pub(super) fn next_id(state: &Value, key: &str) -> Result<Option<u64>, &'static str> {
    match state.get(key) {
        Some(value) if value.as_u64() == Some(0) => Ok(None),
        Some(value) => positive_safe_u64(value)
            .map(Some)
            .ok_or("Invalid Gacha ID counter"),
        None => Err("Missing Gacha ID counter"),
    }
}

pub(super) fn after_id(id: u64) -> Option<u64> {
    // The successor of the last representable ID is the durable exhausted state.
    (id < MAX_SAFE_INTEGER).then(|| id + 1)
}

pub(super) fn owned_ids(state: &Value, draws: u32) -> Result<u64, &'static str> {
    let next = next_id(state, "next_owned_instance_id")?.ok_or("Gacha owned IDs exhausted")?;
    // Available IDs = MAX_SAFE_ID - next + 1, including the last valid ID.
    if MAX_SAFE_INTEGER - next + 1 < u64::from(draws) {
        return Err("Insufficient Gacha owned IDs");
    }
    Ok(next)
}

fn issued(state: &Value, id: u64) -> Result<bool, &'static str> {
    Ok((1..=MAX_SAFE_INTEGER).contains(&id)
        && next_id(state, "next_gacha_operation_id")?.is_none_or(|next| id < next))
}

pub(super) fn allocate(state: &mut Value) -> Result<Value, &'static str> {
    super::storage::economy_inventory(state)?;
    let current =
        next_id(state, "next_gacha_operation_id")?.ok_or("Gacha operation IDs exhausted")?;
    state["next_gacha_operation_id"] = json!(after_id(current).unwrap_or(0));
    Ok(json!(current))
}

pub(super) fn commit(state: &mut Value, data: &Value) -> Result<Value, &'static str> {
    let inventory = super::storage::economy_inventory(state)?;
    let draw: DrawCommit =
        serde_json::from_value(data.clone()).map_err(|_| "Invalid Gacha result")?;
    let key = draw.operation_id.to_string();
    if let Some(receipt) = state["gacha_receipts"].get(&key) {
        validate_receipt(&key, receipt)?;
        return Ok(receipt.clone());
    }
    if !issued(state, draw.operation_id)? {
        return Err("Gacha operation was not issued");
    }
    if super::storage::pending(state)? {
        return Err("先にQuestの報酬を確認してください");
    }
    if draw.player_id.0 == u64::MAX
        || draw.gacha_id != 0
        // The recorded seed must equal the bitwise XOR of the recorded time and player ID.
        || draw.seed.0 != (draw.time_us.0 ^ draw.player_id.0)
        || !crate::assets::browser_policy::hash(&data["manifest_sha256"])
        || !crate::assets::browser_policy::hash(&data["table_sha256"])
        || !valid_table_origin(data, draw.currency)
        || draw.time_us.0 <= stored_time(&state["last_gacha_time_us"])?
    {
        return Err("Invalid Gacha result identity");
    }
    if let Some(reason) = draw
        .character_ids
        .iter()
        .find_map(|&id| crate::assets::character_source::character_id_error(id))
    {
        return Err(reason);
    }
    let draws = u32::try_from(draw.character_ids.len()).map_err(|_| "Invalid Gacha draw count")?;
    let DrawCapacity {
        item,
        balance,
        free,
        ..
    } = capacity(state, inventory, draw.currency, draws)?;
    let balance_revision = advance(&state["offline_balance_revision"])?;
    let inventory_revision = advance(&state["inventory_revision"])?;
    let mut instance_ids = (owned_ids(state, draws)?..=MAX_SAFE_INTEGER).take(draws as usize);
    let mut awarded = Vec::with_capacity(free.len());
    if draw
        .verified_ranks
        .iter()
        .any(|(id, rank)| *rank > 4 || !draw.character_ids.contains(id))
    {
        return Err("Invalid verified draw rank");
    }
    let threshold = super::storage::sale_locks::auto_sale_lock_threshold(state)?;
    if draw
        .character_ids
        .iter()
        .any(|id| !draw.verified_ranks.contains_key(id))
    {
        return Err("正式rankを確認できないため、ガチャの取得を確定できません。");
    }
    let has_unit_settings =
        state.get("owned_unit_settings").is_some() || super::progress::has_progress_fields(state);
    let settings_revision = if has_unit_settings {
        super::party_storage::owned_unit_settings(state)?;
        Some(advance(
            &state[super::party_storage::UNIT_SETTINGS_REVISION],
        )?)
    } else {
        None
    };
    let empty_settings =
        settings_revision.map(|_| json!(super::party_storage::OwnedUnitSettings::default()));
    for ((index, character_id), next_instance) in free
        .into_iter()
        .zip(draw.character_ids)
        .zip(instance_ids.by_ref())
    {
        let instance = json!({"owned_instance_id":next_instance,"character_id":character_id});
        state["owned_characters"][index] = super::storage::owned_slot(next_instance, character_id);
        if let Some(settings) = &empty_settings {
            state["owned_unit_settings"][next_instance.to_string()] = settings.clone();
        }
        if let Some(minimum) = threshold
            && draw
                .verified_ranks
                .get(&character_id)
                .is_some_and(|rank| *rank >= minimum)
        {
            state["owned_sale_locks"]
                .as_object_mut()
                .ok_or("Invalid owned sale locks")?
                .insert(next_instance.to_string(), json!(true));
        }
        awarded.push(instance);
    }
    let receipt = json!({"gacha_operation_id":draw.operation_id,"seed":draw.seed,
        "currency":draw.currency,"gacha_id":draw.gacha_id,"player_id":draw.player_id,
        "manifest_sha256":draw.manifest_sha256,
        "game_assets_commit":draw.game_assets_commit,"table_path":draw.table_path,
        "table_sha256":draw.table_sha256,"time_us":draw.time_us,"awarded":awarded,
        "offline_balance_revision":balance_revision,"inventory_revision":inventory_revision});
    state["balances"][item] = json!(balance);
    state["offline_balance_revision"] = json!(balance_revision);
    state["inventory_revision"] = json!(inventory_revision);
    if let Some(revision) = settings_revision {
        state[super::party_storage::UNIT_SETTINGS_REVISION] = json!(revision);
    }
    let last = awarded
        .last()
        .and_then(|award| award["owned_instance_id"].as_u64());
    state["next_owned_instance_id"] = json!(last.and_then(after_id).unwrap_or(0));
    state["last_gacha_time_us"] = json!(draw.time_us);
    state["gacha_receipts"][key] = receipt.clone();
    Ok(receipt)
}
