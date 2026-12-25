use super::character_growth::{MAX_AWAKENINGS, maximum_level};
use crate::serialization::{
    json::canonical_u32,
    value::{positive_safe_u64 as count, safe_u64 as integer},
};
use serde_json::{Value, json};

mod entry;
pub(super) use entry::kuu_access_times;
mod resume;
pub use resume::recovery_action;
mod reward_capacity;
mod rewards;
pub(super) mod sale_locks;
pub(crate) use sale_locks::owned_sale_locks;
pub(crate) use sale_locks::prepare_owned_sale;

#[cfg(target_arch = "wasm32")]
pub(crate) use resume::UNSUPPORTED_CHECKPOINT_SCHEMA;

const MAX_SAFE: u64 = super::data::MAX_OFFLINE_AMOUNT;
pub(crate) const QUEST_DISPLAY_PENDING: &str = "quest_display_pending";
pub(crate) const QUEST_CHECKPOINT: &str = "quest_checkpoint";
pub(crate) const RETURN_CANDIDATE: &str = "quest_return_candidate";
const MAX_EPISODE_PT: u64 = 7_500;
const EPISODE_LEVEL_THRESHOLDS: [u64; 5] = [500, 1_500, 3_000, 5_000, MAX_EPISODE_PT];

fn episode_reward_increment(current: u64, gross: u64) -> u64 {
    // Awarded points = min(gross points, max(0, level cap − current points)).
    gross.min(MAX_EPISODE_PT.saturating_sub(current))
}

pub fn displayed_episode_level(points: u64) -> u64 {
    // Displayed level = number of cumulative thresholds reached; the saved points are unchanged.
    EPISODE_LEVEL_THRESHOLDS.partition_point(|&threshold| threshold <= points) as u64
}

pub fn internal_episode_level(points: u64) -> u64 {
    // Internal level = max(0, displayed level - 1).
    displayed_episode_level(points).saturating_sub(1)
}

pub enum InitialOwnership<'a> {
    Standard,
    FullComplete,
    UltraAndSuperSuperRareComplete(&'a std::collections::BTreeMap<u32, u8>),
}

pub fn initial_state(sources: &crate::assets::game_assets::Sources) -> Result<Value, &'static str> {
    initial_state_for(sources, InitialOwnership::Standard)
}

pub fn initial_state_for(
    sources: &crate::assets::game_assets::Sources,
    mode: InitialOwnership<'_>,
) -> Result<Value, &'static str> {
    if sources.characters.is_empty()
        || ["1", "2", "3", "4"]
            .iter()
            .any(|id| !sources.items.contains_key(*id))
    {
        return Err("Validated Character and OfflineItem masters are required");
    }
    let mut characters = Vec::new();
    for (&id, character) in &sources.characters {
        let included = match mode {
            InitialOwnership::Standard => character.bp == 0,
            InitialOwnership::FullComplete => true,
            InitialOwnership::UltraAndSuperSuperRareComplete(ranks) => {
                let base = crate::assets::character_source::base_character_id(id);
                let rank = ranks.get(&base).filter(|&&rank| rank <= 4).ok_or(
                    "All Character ranks must be resolved for UR and SSR complete ownership",
                )?;
                matches!(*rank, 3 | 4)
            }
        };
        if included {
            characters.push(id);
        }
    }
    let capacity = crate::assets::gacha_source::OWNERSHIP_LIMIT as usize;
    if matches!(mode, InitialOwnership::Standard) && characters.is_empty() {
        return Err("Standard ownership requires a BP=0 Character");
    }
    if characters.len() > capacity {
        return Err("Initial ownership exceeds capacity");
    }
    let mut owned = vec![empty_owned_slot(); capacity];
    let mut episode_points = serde_json::Map::new();
    for (index, id) in characters.iter().enumerate() {
        // Ascending Character IDs receive consecutive instance IDs, starting at one.
        owned[index] = owned_slot((index + 1) as u64, *id);
        if !matches!(mode, InitialOwnership::Standard) {
            owned[index]["level"] =
                json!(maximum_level(u64::from(*id)).ok_or("Invalid Character type")?);
            owned[index]["limit_break"] = json!(MAX_AWAKENINGS);
            episode_points.insert(id.to_string(), json!(MAX_EPISODE_PT));
        }
    }
    Ok(
        json!({"initialized":true,"next_run_id":1,"offline_balance_revision":0,
        "balances":{"1":0,"2":0,"3":0,"4":0},"results":{},"applied_runs":[],"quest_clear_flags":{},"story_read_flags":{},
        "kuu_access":null,"quest_entry_pending":null,
        "owned_sale_locks":{},"auto_sale_lock_min_rank":"SUPER SUPER RARE","last_quest_party_id":0,
        "episode_pt_by_character_id":episode_points,"gacha_receipts":{},"owned_characters":owned,
        "next_owned_instance_id":characters.len() + 1,"inventory_revision":0,
        "next_gacha_operation_id":1,"last_gacha_time_us":"0"}),
    )
}

pub fn story_read_flags(state: &Value) -> Result<&serde_json::Map<String, Value>, &'static str> {
    let invalid = "Invalid story read flags; saved data was preserved";
    let flags = state["story_read_flags"].as_object().ok_or(invalid)?;
    if flags
        .iter()
        .any(|(sid, value)| *value != true || canonical_u32(sid).is_err())
    {
        return Err(invalid);
    }
    Ok(flags)
}
pub(super) fn empty_owned_slot() -> Value {
    json!({"owned_instance_id":0,"character_id":0,"level":0,"limit_break":0})
}

pub(super) fn owned_slot(instance: u64, character: u32) -> Value {
    json!({"owned_instance_id":instance,"character_id":character,"level":1,"limit_break":0})
}

fn valid_growth(entry: &Value) -> bool {
    entry["character_id"]
        .as_u64()
        .and_then(maximum_level)
        .is_some_and(|maximum| {
            entry["level"]
                .as_u64()
                .is_some_and(|level| (1..=maximum).contains(&level))
        })
        && entry["limit_break"]
            .as_u64()
            .is_some_and(|limit| limit <= MAX_AWAKENINGS)
}

pub fn economy_inventory(state: &Value) -> Result<&Value, &'static str> {
    quest_clear_flags(state)?;
    story_read_flags(state)?;
    let error = "オフライン経済の保存データが不正です。";
    if state["initialized"] != true
        || ["1", "2", "3", "4"]
            .iter()
            .any(|id| integer(&state["balances"][*id]).is_none())
        || integer(&state["offline_balance_revision"]).is_none()
        || integer(&state["inventory_revision"]).is_none()
        || count(&state["next_run_id"]).is_none()
        || super::gacha_storage::next_id(state, "next_gacha_operation_id").is_err()
        || super::gacha_storage::stored_time(&state["last_gacha_time_us"]).is_err()
        || !state["gacha_receipts"].is_object()
    {
        return Err(error);
    }
    results(state)?;
    applied(state, 0)?;
    episode_points(&state["episode_pt_by_character_id"])?;
    owned_inventory(state)
}

pub(super) fn owned_inventory(state: &Value) -> Result<&Value, &'static str> {
    let error = "オフライン経済の所持データが不正です。";
    let next = super::gacha_storage::next_id(state, "next_owned_instance_id")?;
    let inventory = &state["owned_characters"];
    let entries = inventory
        .as_array()
        .filter(|entries| entries.len() == crate::assets::gacha_source::OWNERSHIP_LIMIT as usize)
        .ok_or(error)?;
    let mut ids = std::collections::BTreeSet::new();
    let empty = empty_owned_slot();
    for entry in entries.iter().filter(|entry| **entry != empty) {
        if entry.as_object().is_none_or(|record| record.len() != 4)
            || count(&entry["owned_instance_id"])
                .is_none_or(|id| next.is_some_and(|next| id >= next) || !ids.insert(id))
            || !valid_growth(entry)
        {
            return Err(error);
        }
    }
    Ok(inventory)
}
fn episode_points(value: &Value) -> Result<&serde_json::Map<String, Value>, &'static str> {
    let points = value.as_object().ok_or("Invalid Episode Pt details")?;
    if points.iter().any(|(key, value)| {
        !canonical_u32(key).is_ok_and(|id| id != u32::MAX) || integer(value).is_none()
    }) {
        return Err("Invalid Episode Pt details");
    }
    Ok(points)
}
pub(crate) fn quest_clear_flags(
    state: &Value,
) -> Result<&serde_json::Map<String, Value>, &'static str> {
    let invalid = "Invalid Quest clear flags; saved data was preserved";
    let flags = state["quest_clear_flags"].as_object().ok_or(invalid)?;
    if flags.iter().any(|(key, value)| {
        *value != true
            || key
                .strip_suffix(".json")
                .is_none_or(|id| canonical_u32(id).is_err())
    }) {
        return Err(invalid);
    }
    Ok(flags)
}

fn quest_clear_key(id: &Value) -> Result<String, &'static str> {
    let id = id
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("Invalid Quest ID")?;
    Ok(format!("{id}.json"))
}

fn quest_cleared(state: &Value, id: &Value) -> Result<bool, &'static str> {
    Ok(quest_clear_flags(state)?.contains_key(&quest_clear_key(id)?))
}

fn quest_admission_restriction(
    state: &mut Value,
    id: &Value,
    weekday: &Value,
    clocks: &Value,
) -> Result<Option<&'static str>, &'static str> {
    use super::categories::{MIN_NORMAL_QUEST_ID, NormalQuestKind, NormalQuestNumber};
    let id = id
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("Invalid Quest ID")?;
    if id < MIN_NORMAL_QUEST_ID {
        return Ok(None);
    }
    let number = NormalQuestNumber::from_id(id).ok_or("通常QuestのIDが不正です。")?;
    match number.kind {
        NormalQuestKind::Daily => {
            let weekday = weekday
                .as_u64()
                .filter(|day| *day <= u64::from(NormalQuestNumber::LAST_WEEKDAY_INDEX))
                .ok_or("Invalid Quest weekday")?;
            Ok((weekday != u64::from(number.group)).then_some("QUEST_DAILY_UNAVAILABLE"))
        }
        NormalQuestKind::Challenge | NormalQuestKind::GrandEscalier => {
            let is_grand = number.kind == NormalQuestKind::GrandEscalier;
            if let Some(previous) = number.prior_attribute_stage() {
                let previous = previous.quest_id().ok_or("Invalid prerequisite Quest ID")?;
                if !quest_cleared(state, &json!(previous))? {
                    return Ok(Some(if is_grand {
                        "QUEST_GRAND_FLOOR_LOCKED"
                    } else {
                        "QUEST_CHALLENGE_STAGE_LOCKED"
                    }));
                }
            }
            Ok(is_grand.then_some("QUEST_GRAND_KEY_UNAVAILABLE"))
        }
        NormalQuestKind::CouManor => {
            if state["kuu_access"].is_null() || clocks.is_null() {
                return Ok(Some("QUEST_KUU_KEY_UNAVAILABLE"));
            }
            let remaining =
                entry::observe_kuu_access(state, &clocks["wall"], &clocks["monotonic"])?;
            Ok((remaining.as_u64() == Some(0)).then_some("QUEST_KUU_ACCESS_EXPIRED"))
        }
    }
}

fn results(state: &Value) -> Result<&serde_json::Map<String, Value>, &'static str> {
    state["results"].as_object().ok_or("保存データが不正です")
}

pub fn home_progress<'a>(
    state: &Value,
    character_ids: impl Iterator<Item = u32>,
    character_name: impl Fn(u32) -> Option<&'a str>,
) -> Result<Value, String> {
    economy_inventory(state)?;
    let points = episode_points(&state["episode_pt_by_character_id"])?;
    let mut ids = character_ids.collect::<std::collections::BTreeSet<_>>();
    for key in points.keys() {
        ids.insert(canonical_u32(key)?);
    }
    let episode: Vec<_> = ids
        .into_iter()
        .map(|id| {
            json!({"character_id":id,"name":character_name(id),
        "points":points.get(&id.to_string()).and_then(Value::as_u64).unwrap_or(0)})
        })
        .collect();
    let mut history = std::collections::BTreeMap::new();
    let next_run = count(&state["next_run_id"]).ok_or("Invalid saved Quest Run counter")?;
    let ledger_error = "Invalid applied Run ledger";
    let mut applied_runs = std::collections::BTreeSet::new();
    for entry in state["applied_runs"].as_array().ok_or(ledger_error)? {
        let id = count(entry)
            .filter(|id| *id < next_run)
            .ok_or(ledger_error)?;
        if !applied_runs.insert(id) {
            return Err(ledger_error.into());
        }
    }
    for (key, result) in results(state)? {
        let run = count(&result["quest_run_id"])
            .filter(|id| *id < next_run && id.to_string() == *key)
            .ok_or("Invalid saved Quest Run identity")?;
        if result["result_finalized"] != true
            || u32::try_from(result["quest_id"].as_u64().unwrap_or(u64::MAX)).is_err()
        {
            return Err("Invalid saved Quest result".into());
        }
        if result["outcome"] == "defeat" {
            count(&result["wave_index"])
                .and_then(|wave| u32::try_from(wave).ok())
                .ok_or("不正なQuest敗北履歴のWaveです")?;
        } else {
            rewards::validate_history_reward(result)?;
        }
        if applied_runs.contains(&run)
            != (result["outcome"] != "defeat" && result["reward_applied"] == true)
        {
            return Err("Quest result does not match the applied Run ledger".into());
        }
        history.insert(run, result);
    }
    Ok(json!({"episode":episode,"history":history.values().rev().collect::<Vec<_>>()}))
}
pub(super) fn pending(state: &Value) -> Result<bool, &'static str> {
    Ok(results(state)?.values().any(rewards::is_unacknowledged))
}

fn finalize_defeat(state: &mut Value, identity: &Value) -> Result<Value, &'static str> {
    let run = count(&identity["quest_run_id"])
        .filter(|run| *run < integer(&state["next_run_id"]).unwrap_or(0))
        .ok_or("不正なQuest敗北結果です")?;
    let quest = identity["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("不正なQuest敗北結果です")?;
    let wave = count(&identity["wave_index"])
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("不正なQuest敗北結果です")?;
    let key = run.to_string();
    let result = json!({"quest_run_id":run,"quest_id":quest,"wave_index":wave,
        "result_finalized":true,"outcome":"defeat"});
    let existing = results(state)?.get(&key);
    if existing == Some(&result) {
        return Ok(result);
    }
    if existing.is_some() || applied(state, run)? {
        return Err("確定済み結果と一致しません");
    }
    state["results"][key] = result.clone();
    Ok(result)
}
fn applied(state: &Value, run: u64) -> Result<bool, &'static str> {
    let ledger = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    let mut found = false;
    // A matching run must not hide a corrupt record later in the ledger.
    for value in ledger {
        let id = count(value).ok_or("Invalid applied Run ledger")?;
        found |= id == run;
    }
    Ok(found)
}

fn allocatable_run_id(state: &Value) -> Option<u64> {
    // Allocating a run also stores its successor, so the final value is reserved.
    count(&state["next_run_id"]).filter(|&id| id < MAX_SAFE)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn validate_quest_entry_record(state: &Value) -> Result<(), &'static str> {
    if state.get("quest_entry_pending").is_none() {
        return Err("クエスト入場記録がありません。保存データは保持されています。");
    }
    entry::pending_entry(state).map(|_| ())
}

fn validated_entry(state: &Value) -> Result<Option<&Value>, String> {
    if !state.is_object() || state["initialized"] != true || !state["balances"].is_object() {
        return Err("保存データが不正です".into());
    }
    quest_clear_flags(state)?;
    story_read_flags(state)?;
    results(state)?;
    Ok(entry::pending_entry(state)?)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn recovery_precedes_story(state: &Value) -> Result<bool, String> {
    let journal = validated_entry(state)?;
    Ok(!rewards::pending_reward(state)?.is_null()
        || journal.is_some()
        || !state[super::progress::STORY_DEFEAT_DECLINE].is_null())
}

pub fn read_continue_quote(state: &Value, quest: &Value) -> Result<Value, String> {
    validated_entry(state)?;
    Ok(entry::continue_quote(state, quest)?)
}

pub fn apply(mut state: Value, operation: &str, a: &Value) -> Result<Value, String> {
    let journal = validated_entry(&state)?;
    if !state[super::progress::STORY_DEFEAT_DECLINE].is_null()
        && (matches!(operation, "retryCheckpoint" | "commitRetryCheckpoint")
            || (journal.is_some()
                && matches!(
                    operation,
                    "pendingQuestEntry" | "paidContinueRecovery" | "finishQuestEntry"
                )))
    {
        return Err("クエスト入場と撤退が競合しています。保存データは保持されています。".into());
    }
    if journal.is_some()
        && !matches!(
            operation,
            "pendingReward" | "pendingQuestEntry" | "paidContinueRecovery" | "finishQuestEntry"
        )
    {
        return Err("未完了のクエスト入場を復旧してください。".into());
    }
    let answer = match operation {
        "economyInventory" => economy_inventory(&state)?.clone(),
        "economySnapshot" => super::gacha_storage::economy_snapshot(&state)?,
        "gachaReceiptSnapshot" => super::gacha_storage::receipt_snapshot(&state, a)?,
        "allocateGacha" => super::gacha_storage::allocate(&mut state)?,
        "gachaInventory" => super::gacha_storage::inventory(&state)?.clone(),
        "gachaInventoryQuote" => super::gacha_storage::inventory_quote(&state, a)?,
        "gachaPreflight" => super::gacha_storage::preflight(&state, a)?,
        "gachaClock" => super::gacha_storage::next_time(&state, &a[0])?,
        "gachaPlayerId" => json!(super::gacha_storage::player_id(&a[0])?),
        "gachaReceipt" => super::gacha_storage::receipt(&state, &a[0])?,
        "gachaReceiptHistory" => super::gacha_storage::history(&state)?,
        "latestGachaReceipt" => super::gacha_storage::latest_receipt(&state)?,
        "commitGacha" => super::gacha_storage::commit(&mut state, &a[0])?,
        "commitQuotedGacha" => super::gacha_storage::commit_quoted(&mut state, a)?,
        "cancelQuestPreparation" => resume::cancel_preparation(&mut state)?,
        "prepareQuestReturn" => {
            resume::cancel_preparation(&mut state)?;
            if !state[QUEST_CHECKPOINT].is_null()
                || !state[super::progress::QUEST_RETURN_PENDING].is_null()
                || pending(&state)?
            {
                return Err("先に保存済みのQuestを確認してください。".into());
            }
            let generation = integer(&a[1]).ok_or("Invalid deletion generation")?;
            let quest_id = integer(&a[0])
                .and_then(|id| u32::try_from(id).ok())
                .filter(|&id| super::categories::has_supported_quest_id_format(id))
                .ok_or("Invalid Quest ID")?;
            let selection = a[2].as_object().ok_or("Invalid Quest selection")?;
            state[RETURN_CANDIDATE] =
                json!({"quest_id":quest_id, "generation":generation, "selection":selection});
            Value::Null
        }
        "allocateRun" => {
            if !state[QUEST_CHECKPOINT].is_null() {
                return Err("先に保存済みのQuestを確認してください。".into());
            }
            if pending(&state)? {
                return Err("先にQuestの報酬を確認してください".into());
            }
            if let Some(failure) = reward_capacity::reward_capacity_failure(&state, &a[0])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            let id = allocatable_run_id(&state).ok_or("QuestRunIDの上限です")?;
            if !state[RETURN_CANDIDATE].is_null() {
                if state[RETURN_CANDIDATE]["quest_id"] != a[1]["quest_id"]
                    || state[RETURN_CANDIDATE]["generation"] != a[1]["generation"]
                {
                    return Err("出撃準備の帰還情報が更新されました。".into());
                }
                state[RETURN_CANDIDATE]["run_id"] = json!(id);
            }
            state["next_run_id"] = json!(id + 1);
            if !state[RETURN_CANDIDATE].is_null() && !state["story_viewing_pending"].is_null() {
                super::progress::bind_story_viewing_checkpoint(
                    &mut state,
                    integer(&a[1]["generation"]).ok_or("Invalid deletion generation")?,
                    count(&a[1]["party_id"]).ok_or("Invalid Quest party ID")?,
                    &json!({"quest_id":a[1]["quest_id"],"quest_run_id":id}),
                )?;
            }
            state.as_object_mut().unwrap().remove(QUEST_DISPLAY_PENDING);
            if let Some(quest_id) = a[1]["quest_id"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                && !super::categories::StoryPart::has_quest_id_format(quest_id)
                && let Some(name) = a[1]["quest_name"]
                    .as_str()
                    .filter(|name| !name.trim().is_empty())
            {
                state[QUEST_DISPLAY_PENDING] =
                    json!({"quest_run_id":id,"quest_id":quest_id,"quest_name":name});
            }
            json!(id)
        }
        "retryCheckpoint" | "commitRetryCheckpoint" => {
            let (journal, balance, revision) = entry::prepare_continue(&state, &a[0], &a[1])?;
            let currency = entry::CONTINUE_ITEM_ID.to_string();
            let mut after_cost = state.clone();
            after_cost["balances"][&currency] = json!(balance);
            after_cost["offline_balance_revision"] = json!(revision);
            if let Some(failure) = reward_capacity::reward_capacity_failure(&after_cost, &a[2])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            if operation == "commitRetryCheckpoint" {
                if a[3] != journal {
                    return Err("コンティニューの確認内容が変わりました。".into());
                }
                state["balances"][&currency] = json!(balance);
                state["offline_balance_revision"] = json!(revision);
                state["next_run_id"] = json!(journal["new_run_id"].as_u64().unwrap() + 1);
                if state[QUEST_DISPLAY_PENDING]["quest_run_id"] == journal["old_run_id"]
                    && state[QUEST_DISPLAY_PENDING]["quest_id"] == journal["quest_id"]
                {
                    state[QUEST_DISPLAY_PENDING]["quest_run_id"] = journal["new_run_id"].clone();
                }
                state["quest_entry_pending"] = journal.clone();
                super::progress::carry_story_quest_return_on_continue(&mut state);
                if state.get(QUEST_CHECKPOINT).is_some() {
                    if state[QUEST_CHECKPOINT] != a[0] {
                        return Err("再挑戦対象の保存データが更新されました。".into());
                    }
                    state[QUEST_CHECKPOINT] = journal["snapshot"].clone();
                }
            }
            journal
        }
        "pendingQuestEntry" => {
            if let Some(entry) = journal
                && !a[0].is_null()
            {
                let defeated = &state["results"][entry["old_run_id"].to_string()];
                if entry["old_run_id"] != a[0]["quest_run_id"]
                    || entry["quest_id"] != a[0]["quest_id"]
                    || defeated["wave_index"] != a[0]["wave_index"]
                {
                    return Err("クエストの再挑戦操作が更新されました。".into());
                }
            }
            journal.cloned().unwrap_or(Value::Null)
        }
        "observeKuuAccess" => entry::observe_kuu_access(&mut state, &a[0], &a[1])?,
        "setOwnedSaleLocks" => sale_locks::set_owned_sale_locks(&mut state, &a[0], &a[1], &a[2])?,
        "setQuestHelper" => super::progress::set_quest_helper(&mut state, &a[0], &a[1], &a[2])?,
        "setLeader" => super::progress::set_leader(&mut state, &a[0], &a[1], &a[2])?,
        "autoSaleLockRank" => sale_locks::auto_sale_lock_rank(&state)?.clone(),
        "setAutoSaleLockRank" => sale_locks::set_auto_sale_lock_rank(&mut state, &a[0], &a[1])?,
        "finishQuestEntry" => {
            let journal = journal.ok_or("未完了のクエスト入場がありません。")?;
            if journal["snapshot_sha256"] != a[0] {
                return Err("クエスト入場の保存結果が一致しません。".into());
            }
            state["quest_entry_pending"] = Value::Null;
            Value::Null
        }
        "checkRewardCapacity" => {
            if let Some(failure) = reward_capacity::reward_capacity_failure(&state, &a[0])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            Value::Null
        }
        "questCleared" => json!(quest_cleared(&state, &a[0])?),
        "questAdmissionRestriction" => {
            let clocks = a
                .as_array()
                .and_then(|args| args.last())
                .filter(|value| value.is_object())
                .unwrap_or(&Value::Null);
            json!(quest_admission_restriction(
                &mut state, &a[0], &a[1], clocks
            )?)
        }
        "recordStoryRead" => {
            let sid = a[0].as_str().ok_or("Invalid story sid")?;
            canonical_u32(sid)?;
            let already_read = story_read_flags(&state)?.contains_key(sid);
            if !already_read {
                state["story_read_flags"][sid] = json!(true);
            }
            json!(!already_read)
        }
        "results" => state.clone(),
        "finalize" => rewards::finalize(&mut state, a)?,
        "finalizeDefeat" => finalize_defeat(&mut state, &a[0])?,
        "receive" => rewards::receive(&mut state, &a[0])?,
        "rewardRecoveryPlan" => match rewards::recovery_plan(&state, &a[0]) {
            Ok(plan) => plan,
            Err(reason) => json!({"read_only":true,"reason":reason}),
        },
        "receiveRecovered" => rewards::receive_recovered(&mut state, &a[0], &a[1])?,
        "acknowledge" => rewards::acknowledge(&mut state, &a[0])?,
        "pendingReward" => rewards::pending_reward(&state)?,
        "readAppliedReward" => rewards::read_applied_reward(&state, &a[0], a[1] == true)?,
        "paidContinueRecovery" => match journal {
            Some(journal) if journal["previous_sha256"] == a[0] => {
                let old_run = journal["old_run_id"].to_string();
                json!({"value":{"kind":resume::PAID_CONTINUE,"result":{"quest_run_id":journal["old_run_id"],
                    "quest_id":journal["quest_id"],"wave_index":state["results"][old_run]["wave_index"]}},
                    "checkpointDigest":a[0]})
            }
            Some(_) => json!({"value":{"kind":"quest_entry_pending"}}),
            None => Value::Null,
        },
        "recovery" => resume::recovery(&state, a)?,
        "canSave" => resume::can_save(&state, a)?,
        "saveRunCheckpoint" => resume::save_run_checkpoint(&mut state, a)?,
        "removeRunCheckpoint" => resume::remove_run_checkpoint(&mut state, a)?,
        "canDelete" => {
            let key = count(&a[0]).ok_or("不正なQuestRunIDです")?.to_string();
            if a[1] == true && pending(&state)? {
                return Err("先にQuestの報酬を確認してください".into());
            }
            if a[1] != true && state["results"][key]["reward_applied"] != true {
                return Err("報酬の保存が完了していません".into());
            }
            Value::Null
        }
        "matchesCheckpoint" => resume::matches_checkpoint(a)?,
        "prepareStoryDefeatDecline" => {
            super::progress::prepare_story_defeat_decline(&mut state, &a[0])?;
            Value::Null
        }
        "finishStoryDefeatDecline" => {
            let generation = integer(&a[0]).ok_or("Invalid deletion generation")?;
            super::progress::finish_story_defeat_decline(&mut state, generation)?;
            Value::Null
        }
        "inspectStoryDefeatDecline" => {
            let generation = integer(&a[0]).ok_or("Invalid deletion generation")?;
            let marker = state[super::progress::STORY_DEFEAT_DECLINE].clone();
            if !marker.is_null() {
                super::progress::finish_story_defeat_decline(&mut state.clone(), generation)?;
            }
            marker
        }
        _ => return Err("不正なQuest保存操作です".into()),
    };
    Ok(json!({"state":state,"answer":answer}))
}
