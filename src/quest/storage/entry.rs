use super::{MAX_SAFE, count, integer, resume, rewards};
use crate::quest::categories::{NormalQuestKind, NormalQuestNumber, has_supported_quest_id_format};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const INVALID_ENTRY: &str = "クエスト入場記録が不正です。保存データは保持されています。";
pub(super) const CONTINUE_ITEM_ID: u32 = 1;
const CONTINUE_ITEM_COST: u64 = 1;
const MILLISECONDS_PER_SECOND: u64 = 1000;
const INVALID_KUU_ACCESS: &str = "クー館の有効期間の保存形式が不正です。";
const GRAND_CONTINUE_UNAVAILABLE: &str = "グラン・キーによるコンティニューは準備中です。";

fn continue_costs() -> Value {
    json!([{"item_id":CONTINUE_ITEM_ID,"count":CONTINUE_ITEM_COST}])
}

pub(super) fn continue_quote(state: &Value, quest: &Value) -> Result<Value, &'static str> {
    if !quest.is_null() && is_grand_quest(continue_quest_id(quest)?) {
        return Ok(json!({"affordable":false,"unavailable_reason": GRAND_CONTINUE_UNAVAILABLE}));
    }
    let balance = integer(&state["balances"][CONTINUE_ITEM_ID.to_string()])
        .ok_or("聖王石の残高を確認できません。")?;
    Ok(json!({"balance":balance,"cost":CONTINUE_ITEM_COST,
        "affordable":balance >= CONTINUE_ITEM_COST}))
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub(super) fn pending_entry(state: &Value) -> Result<Option<&Value>, &'static str> {
    let journal = &state["quest_entry_pending"];
    if journal.is_null() {
        return Ok(None);
    }
    let snapshot = journal["snapshot"].as_str().ok_or(INVALID_ENTRY)?;
    let decoded = crate::serialization::json::parse_value(snapshot).map_err(|_| INVALID_ENTRY)?;
    let new = count(&journal["new_run_id"]).ok_or(INVALID_ENTRY)?;
    let old = count(&journal["old_run_id"]).ok_or(INVALID_ENTRY)?;
    let quest_id = journal["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or(INVALID_ENTRY)?;
    let previous_hash = journal["previous_sha256"]
        .as_str()
        .filter(|hash| crate::serialization::valid_sha256(hash))
        .ok_or(INVALID_ENTRY)?;
    let defeated = &state["results"][old.to_string()];
    let applied = rewards::validated_applied_runs(state)?;
    if old >= new
        || count(&state["next_run_id"]) != new.checked_add(1)
        || count(&state["offline_balance_revision"]).is_none_or(|revision| revision >= MAX_SAFE)
        || integer(&state["balances"][CONTINUE_ITEM_ID.to_string()]).is_none()
        || decoded["quest_run_id"] != journal["new_run_id"]
        || decoded["quest_id"] != quest_id
        || defeated["quest_run_id"].as_u64() != Some(old)
        || defeated["result_finalized"] != true
        || defeated["outcome"] != "defeat"
        || rewards::is_unacknowledged(defeated)
        || defeated["quest_id"] != journal["quest_id"]
        || defeated["wave_index"] != decoded["resume_wave_index"]
        || super::results(state)?.contains_key(&new.to_string())
        || applied.contains(&new)
        || journal["costs"] != continue_costs()
        || journal["snapshot_sha256"] == previous_hash
        || journal["snapshot_sha256"] != digest(snapshot)
        || state
            .get(super::QUEST_CHECKPOINT)
            .is_some_and(|stored| stored != &journal["snapshot"])
    {
        return Err(INVALID_ENTRY);
    }
    let version = decoded["schema_version"].as_u64().ok_or(INVALID_ENTRY)?;
    resume::validate_current_checkpoint(&decoded, Some(version)).map_err(|error| {
        if error == resume::UNSUPPORTED_CHECKPOINT_SCHEMA {
            error
        } else {
            INVALID_ENTRY
        }
    })?;
    if !has_supported_quest_id_format(quest_id) {
        return Err(INVALID_ENTRY);
    }
    Ok(Some(journal))
}

pub(super) fn prepare_continue(
    state: &Value,
    previous: &Value,
    identity: &Value,
) -> Result<(Value, u64, u64), &'static str> {
    if state.get("quest_entry_pending").is_none() || state.get("kuu_access").is_none() {
        return Err(
            "旧形式の保存データでは有償コンティニューを利用できません。保存データは保持されています。",
        );
    }
    let (mut snapshot, new_run) = resume::retry_snapshot(state, previous, identity)?;
    if is_grand_quest(continue_quest_id(&snapshot["quest_id"])?) {
        return Err(GRAND_CONTINUE_UNAVAILABLE);
    }
    // Remaining balance = the stored balance minus the confirmed Continue fee.
    let balance = integer(&state["balances"][CONTINUE_ITEM_ID.to_string()])
        .and_then(|balance| balance.checked_sub(CONTINUE_ITEM_COST))
        .ok_or("コンティニューに必要な聖王石が不足しています。")?;
    // Reserve one balance revision for the fee and one for the future reward receipt.
    let revision = integer(&state["offline_balance_revision"])
        .filter(|value| *value <= MAX_SAFE - 2)
        .ok_or("残高の保存世代が上限に達しています。")?
        + 1;
    snapshot["quest_run_id"] = json!(new_run);
    let text = snapshot.to_string();
    Ok((
        json!({
            "new_run_id":new_run,"old_run_id":identity["quest_run_id"],"quest_id":identity["quest_id"],
            "costs":continue_costs(),
            "previous_sha256":digest(previous.as_str().ok_or(INVALID_ENTRY)?),
            "snapshot_sha256":digest(&text),"snapshot":text,
        }),
        balance,
        revision,
    ))
}

fn continue_quest_id(quest: &Value) -> Result<u32, &'static str> {
    quest
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .filter(|&id| has_supported_quest_id_format(id))
        .ok_or("保存済みWaveのQuest IDが不正です。保存データは保持されています。")
}

fn is_grand_quest(quest_id: u32) -> bool {
    NormalQuestNumber::from_id(quest_id)
        .is_some_and(|number| number.kind == NormalQuestKind::GrandEscalier)
}

pub(in crate::quest) fn kuu_access_times(
    state: &Value,
) -> Result<Option<(u64, u64)>, &'static str> {
    let access = state.get("kuu_access").ok_or(INVALID_KUU_ACCESS)?;
    if access.is_null() {
        return Ok(None);
    }
    let start = integer(&access["started_at_ms"]).ok_or(INVALID_KUU_ACCESS)?;
    let expires = integer(&access["expires_at_ms"]).ok_or(INVALID_KUU_ACCESS)?;
    let observed = integer(&access["last_observed_ms"]).ok_or(INVALID_KUU_ACCESS)?;
    // The expiry is the start time plus the specified access duration in milliseconds.
    let milliseconds =
        super::super::categories::COU_MANOR_DURATION_SECONDS * MILLISECONDS_PER_SECOND;
    if start.checked_add(milliseconds) != Some(expires)
        || start > observed
        || access.as_object().is_none_or(|fields| fields.len() != 3)
    {
        return Err(INVALID_KUU_ACCESS);
    }
    Ok(Some((expires, observed)))
}

pub(super) fn observe_kuu_access(
    state: &mut Value,
    wall: &Value,
    monotonic: &Value,
) -> Result<Value, &'static str> {
    let Some((expires, observed)) = kuu_access_times(state)? else {
        return Ok(json!(0));
    };
    let wall = integer(wall).ok_or("端末の時刻を取得できません。")?;
    let monotonic = integer(monotonic).ok_or("経過時刻を取得できません。")?;
    let now = if wall < observed {
        observed.max(expires)
    } else {
        wall.max(monotonic).max(observed)
    };
    state["kuu_access"]["last_observed_ms"] = json!(now);
    // Remaining seconds = ceil(max(0, expires - now) / 1000).
    Ok(json!(
        expires
            .saturating_sub(now)
            .div_ceil(MILLISECONDS_PER_SECOND)
    ))
}
