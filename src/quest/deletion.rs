//! Explicit local deletion plans. Browser adapters perform only the confirmed file operations.
use crate::serialization::value::positive_safe_u64;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

mod economy;
mod journal;
mod paths;

use economy::{apply_economy, currency_id, selected_items};
pub use journal::{finish, guard, initial_control, progress, resume, resume_with_economy};
pub use paths::file_category;
use paths::{category, parse_asset_allowlist, safe_deletion_path};

const CHECKPOINT_FILE: &str = ".cache/quest.json";

pub fn checkpoint_only(plan: &Value) -> bool {
    if plan["categories"] != json!(["checkpoint"]) {
        return false;
    }
    let Some(files) = plan["files"].as_array() else {
        return false;
    };
    match (
        plan["state"].get(super::storage::QUEST_CHECKPOINT),
        files.as_slice(),
    ) {
        (Some(checkpoint), []) => checkpoint.is_string(),
        (None, [file]) => file["path"] == CHECKPOINT_FILE && file["category"] == "checkpoint",
        _ => false,
    }
}

pub fn cleared_inventory(state: &Value) -> Result<Value, &'static str> {
    let inventory = super::storage::owned_inventory(state)?;
    let empty = super::storage::empty_owned_slot();
    if !inventory
        .as_array()
        .unwrap()
        .iter()
        .all(|slot| *slot == empty)
    {
        return Err("削除後の所持正本が不正です。");
    }
    Ok(inventory.clone())
}

pub fn reset_inventory(state: &Value, control: &Value) -> Result<Value, &'static str> {
    let pending = &control["pending"];
    let selected = categories(&pending["categories"])?;
    if selected.contains("ownership") {
        super::party_storage::verify_ownership_reset_party_journal(state, &pending["party_reset"])?;
    } else if selected.contains("party") && pending["duplicate_inventory_reset"] == true {
        super::party_storage::verify_placement_reset_party_journal(state, &pending["party_reset"])?;
    } else {
        return Err("Unconfirmed inventory reset");
    }
    Ok(super::storage::owned_inventory(state)?.clone())
}

const RESET_EMPTY_OBJECTS: [&str; 7] = [
    "results",
    "quest_clear_flags",
    "story_read_flags",
    "episode_pt_by_character_id",
    "gacha_receipts",
    "owned_sale_locks",
    "owned_unit_settings",
];
const RESET_NULL_FIELDS: [&str; 4] = [
    "kuu_access",
    "quest_entry_pending",
    "story_viewing_pending",
    "quest_return_pending",
];

fn clear_checkpoint(state: &mut Value) {
    use super::storage;
    if !state[storage::QUEST_CHECKPOINT].is_null() {
        state[storage::QUEST_CHECKPOINT] = Value::Null;
        state[super::progress::QUEST_RETURN_PENDING] = Value::Null;
        state[storage::QUEST_DISPLAY_PENDING] = Value::Null;
    }
    if !state[storage::RETURN_CANDIDATE].is_null() {
        state[storage::RETURN_CANDIDATE] = Value::Null;
    }
}

/// Construct the economy payload for an explicitly confirmed whole-progress reset.
/// The caller must commit it with a new deletion generation and a recovery journal.
pub fn prepare_progress_reset(state: &Value) -> Result<Value, &'static str> {
    use super::{party_storage, progress::ProgressStatus, storage};
    available(state)?;
    let progress = ProgressStatus::from_economy(state)?;
    if progress.ownership_mode.is_none() || state.get("initial_party_pending").is_some() {
        return Err("Offline ownership is not ready for a progress reset");
    }
    if !state["quest_party_edit_pending"].is_null() {
        return Err("Recover the pending Quest party edit before resetting progress");
    }
    storage::economy_inventory(state)?;
    party_storage::owned_unit_settings(state)?;
    super::gacha_storage::history(state)?;
    super::gacha_storage::owned_ids(state, party_storage::INITIAL_MEMBER_COUNT as u32)?;
    let revision = counter(&state["offline_balance_revision"])?;
    let inventory_revision = counter(&state["inventory_revision"])?;
    let settings_revision = counter(&state[party_storage::UNIT_SETTINGS_REVISION])?;
    // Reset and subsequent distribution each require a distinct revision.
    for revision in [revision, inventory_revision, settings_revision] {
        counter(&json!(revision + 1))?;
    }
    let mut reset = state.clone();
    reset["progress_initialized"] = json!(false);
    reset["ownership_mode"] = Value::Null;
    reset["leader"] = Value::Null;
    reset["quest_helper"] = Value::Null;
    reset["story_unlock_all"] = json!(false);
    reset["story_part_unlocks"] = json!(super::progress::StoryPartUnlocks::initial(false));
    reset["balances"] = json!({"1":0,"2":0,"3":0,"4":0});
    for key in RESET_EMPTY_OBJECTS {
        reset[key] = json!({});
    }
    for key in RESET_NULL_FIELDS {
        reset[key] = Value::Null;
    }
    clear_checkpoint(&mut reset);
    reset
        .as_object_mut()
        .unwrap()
        .remove(storage::QUEST_DISPLAY_PENDING);
    reset["owned_characters"] = json!(vec![
        storage::empty_owned_slot();
        crate::assets::gacha_source::OWNERSHIP_LIMIT as usize
    ]);
    reset["auto_sale_lock_min_rank"] = json!("SUPER SUPER RARE");
    reset["last_quest_party_id"] = json!(0);
    // Advancing revisions invalidates quotes and edits that refer to the previous progress.
    reset["offline_balance_revision"] = json!(revision + 1);
    reset["inventory_revision"] = json!(inventory_revision + 1);
    reset[party_storage::UNIT_SETTINGS_REVISION] = json!(settings_revision + 1);
    validate_progress_reset(&reset)?;
    Ok(reset)
}

pub fn validate_progress_reset(state: &Value) -> Result<(), &'static str> {
    use super::{party_storage, progress::ProgressStatus, storage};
    let progress = ProgressStatus::from_economy(state)?;
    let inventory = storage::economy_inventory(state)?;
    party_storage::owned_unit_settings(state)?;
    let empty_slot = storage::empty_owned_slot();
    if progress.ownership_mode.is_some()
        || state.get("initial_party_pending").is_some()
        || positive_safe_u64(&state["next_owned_instance_id"])
            .is_none_or(|next| next <= party_storage::INITIAL_MEMBER_COUNT as u64)
        || positive_safe_u64(&state["offline_balance_revision"]).is_none()
        || positive_safe_u64(&state["inventory_revision"]).is_none()
        || inventory
            .as_array()
            .is_none_or(|slots| slots.iter().any(|slot| *slot != empty_slot))
        || state["balances"] != json!({"1":0,"2":0,"3":0,"4":0})
        || RESET_EMPTY_OBJECTS
            .iter()
            .any(|key| state[*key] != json!({}))
        || RESET_NULL_FIELDS
            .iter()
            .chain(["story_defeat_decline_pending", "quest_party_edit_pending"].iter())
            .any(|key| !state[*key].is_null())
        || state["last_quest_party_id"] != 0
        || state["auto_sale_lock_min_rank"] != "SUPER SUPER RARE"
    {
        return Err("Progress reset has not completed");
    }
    Ok(())
}

const CATEGORIES: [&str; 14] = [
    "currency:1",
    "currency:2",
    "currency:3",
    "currency:4",
    "currency:all",
    "ownership",
    "history",
    "episode",
    "party",
    "checkpoint",
    "assets",
    "settings",
    "cache",
    "queued_imports",
];
const PROGRESS_RESET_CATEGORIES: [&str; 7] = [
    "currency:all",
    "ownership",
    "history",
    "episode",
    "party",
    "checkpoint",
    "settings",
];

pub fn progress_reset_selection() -> Value {
    json!({"categories":PROGRESS_RESET_CATEGORIES,"assetPaths":[],"progressReset":true})
}

fn is_progress_reset(selection: &Value, selected: &BTreeSet<String>) -> Result<bool, &'static str> {
    if selection["progressReset"] != true {
        return Ok(false);
    }
    if selected.len() != PROGRESS_RESET_CATEGORIES.len()
        || !PROGRESS_RESET_CATEGORIES
            .iter()
            .all(|category| selected.contains(*category))
    {
        return Err("Invalid whole-progress reset selection");
    }
    Ok(true)
}
pub fn options() -> Value {
    json!([
        {"id":"currency:1","label":"聖王石","after":"残高を0にする"},
        {"id":"currency:2","label":"ゴールド","after":"残高を0にする"},
        {"id":"currency:3","label":"騎士ポイント","after":"残高を0にする"},
        {"id":"currency:4","label":"騎士メダル","after":"残高を0にする"},
        {"id":"currency:all","label":"全オフラインItem残高","after":"全Itemの残高を0にする"},
        {"id":"ownership","label":"ガチャ所持キャラクター","after":"所持を初期化する"},
        {"id":"history","label":"確認済みQuest・報酬履歴","after":"明細を消去する。再付与防止情報は残す"},
        {"id":"episode","label":"Episode Pt","after":"累計を消去する"},
        {"id":"party","label":"Quest編成","after":"未編成にする"},
        {"id":"checkpoint","label":"Quest再開データ","after":"再開・再挑戦を放棄する"},
        {"id":"assets","label":"利用者取込素材","after":"選択した素材を削除する"},
        {"id":"settings","label":"Client設定","after":"利用者の設定上書きを削除し既定値へ戻す"},
        {"id":"cache","label":"通常キャッシュ","after":"保留素材・派生物・一時ファイルを削除する"},
        {"id":"queued_imports","label":"配置待ちの取り込み","after":"未配置の保存済み素材を破棄する。再取込には元データの選択が必要"}
    ])
}
fn counter(v: &Value) -> Result<u64, &'static str> {
    crate::serialization::value::incrementable_safe_u64(v).ok_or("Invalid deletion counter")
}
fn categories(v: &Value) -> Result<BTreeSet<String>, &'static str> {
    let mut selected = BTreeSet::new();
    for value in v.as_array().ok_or("Invalid deletion selection")? {
        let name = value
            .as_str()
            .filter(|s| CATEGORIES.contains(s) || currency_id(s).is_some())
            .ok_or("Invalid deletion category")?;
        if !selected.insert(name.to_owned()) {
            return Err("Duplicate deletion category");
        }
    }
    if selected.is_empty() {
        return Err("Select at least one deletion category");
    }
    Ok(selected)
}
fn available(state: &Value) -> Result<(), &'static str> {
    if state.is_null() {
        return Ok(());
    }
    if state["initialized"] != true {
        return Err("Offline state is corrupt; deletion cannot initialize it");
    }
    if !state["quest_entry_pending"].is_null() {
        return Err("未完了のクエスト入場を復旧してからデータを削除してください。");
    }
    if !state[super::progress::STORY_DEFEAT_DECLINE].is_null() {
        return Err("未完了のクエスト撤退を復旧してからデータを削除してください。");
    }
    economy::validate_reward_history(state)
}

const INVALID_HISTORY_CHECKPOINT: &str =
    "敗北履歴と再開データの対応を確認できません。保存データは保持されています。";

pub fn history_checkpoint_identity(text: &str) -> Result<Value, &'static str> {
    let snapshot =
        crate::serialization::json::parse_value(text).map_err(|_| INVALID_HISTORY_CHECKPOINT)?;
    if snapshot["schema_version"] != super::checkpoint::SCHEMA_VERSION
        || super::checkpoint::validate_scheduling(&snapshot).is_err()
    {
        return Err(INVALID_HISTORY_CHECKPOINT);
    }
    let run = positive_safe_u64(&snapshot["quest_run_id"]).ok_or(INVALID_HISTORY_CHECKPOINT)?;
    Ok(json!({"quest_run_id":run, "sha256":format!("{:x}", Sha256::digest(text.as_bytes()))}))
}

fn require_defeat_history_ready(state: &Value, selection: &Value) -> Result<(), &'static str> {
    let results = state["results"]
        .as_object()
        .ok_or("Invalid reward history")?;
    if !results.values().any(|result| result["outcome"] == "defeat") {
        return Ok(());
    }
    let observed = selection
        .get("historyCheckpoint")
        .ok_or(INVALID_HISTORY_CHECKPOINT)?;
    if observed.is_null() {
        return Ok(());
    }
    let next_run = positive_safe_u64(&state["next_run_id"]).ok_or(INVALID_HISTORY_CHECKPOINT)?;
    let run = positive_safe_u64(&observed["quest_run_id"])
        .filter(|&run| run < next_run && crate::assets::browser_policy::hash(&observed["sha256"]))
        .ok_or(INVALID_HISTORY_CHECKPOINT)?;
    if results
        .get(&run.to_string())
        .is_some_and(|result| result["outcome"] == "defeat")
    {
        return Err("再挑戦待ちのQuestがあるため、敗北履歴を削除できません。");
    }
    Ok(())
}
fn require_party_reset_available(
    state: &Value,
    selected: &BTreeSet<String>,
) -> Result<(), &'static str> {
    if selected.contains("party") && super::progress::has_progress_fields(state) {
        return Err("初期編成を再作成する処理が利用できないため、編成を削除できません。");
    }
    Ok(())
}

pub fn prepare(
    state: &Value,
    control: &Value,
    selection: &Value,
    files: &Value,
    allowed: &Value,
) -> Result<Value, &'static str> {
    prepare_with_ownership_reset(state, control, selection, files, allowed, &Value::Null)
}

pub fn prepare_with_ownership_reset(
    state: &Value,
    control: &Value,
    selection: &Value,
    files: &Value,
    allowed: &Value,
    reset: &Value,
) -> Result<Value, &'static str> {
    available(state)?;
    if !control["pending"].is_null() {
        return Err("Resume the pending deletion first");
    }
    let generation = counter(&control["generation"])?;
    if counter(&control["next_operation_id"])? == 0 {
        return Err("Invalid deletion operation ID");
    }
    let selected = categories(&selection["categories"])?;
    let progress_reset = is_progress_reset(selection, &selected)?;
    let reset = if progress_reset {
        if !reset.is_null() {
            return Err("Unexpected party reset payload");
        }
        prepare_progress_reset(state)?;
        None
    } else {
        checked_party_reset(state, &selected, reset)?
    };
    let allowed = parse_asset_allowlist(allowed)?;
    let paths: BTreeSet<String> = serde_json::from_value(selection["assetPaths"].clone())
        .map_err(|_| "Invalid selected asset paths")?;
    if paths.iter().any(|p| {
        !matches!(category(p, &allowed), Some(kind @ ("assets" | "queued_imports")) if selected.contains(kind))
    }) {
        return Err("Unmanaged asset selected");
    }
    let mut confirmed = Vec::new();
    let mut seen = BTreeSet::new();
    for file in files.as_array().ok_or("Invalid file inventory")? {
        let path = file["path"].as_str().ok_or("Invalid file path")?;
        if !safe_deletion_path(path) || !seen.insert(path) {
            return Err("Unsafe or duplicate deletion path");
        }
        if let Some(kind) = category(path, &allowed)
            && (selected.contains(kind) || (reset.is_some() && kind == "party"))
            && (!matches!(kind, "assets" | "queued_imports") || paths.contains(path))
        {
            if !crate::assets::browser_policy::hash(&file["sha256"])
                || file["size"].as_u64().is_none()
            {
                return Err("Invalid file fingerprint");
            }
            confirmed.push(
                json!({"path":path,"category":kind,"sha256":file["sha256"],"size":file["size"]}),
            );
        }
    }
    confirmed.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    if progress_reset {
        let summary = vec![
            json!({"category":"progress_reset","label":"ゲーム進行全体の初期化","after":"所持モードを未選択に戻し、初回報酬資格の失効証跡と採番を保持する","count":1,"targets":[]}),
        ];
        return Ok(
            json!({"generation":generation,"selection":selection,"categories":selected,"files":confirmed,"summary":summary,"state":state,"party_reset_plan":null}),
        );
    }
    let economic = selected.iter().any(|s| {
        s.starts_with("currency:") || ["ownership", "history", "episode"].contains(&s.as_str())
    });
    if economic && state.is_null() {
        return Err("Offline economy is not initialized");
    }
    // Validate selected economic fields before showing a confirmation, without mutating the source.
    let mut preview = reset.map_or(state, |value| &value["economy"]).clone();
    if selected.contains("history") {
        require_defeat_history_ready(state, selection)?;
        super::progress::clear_story_recovery_for_history(&mut preview, generation)?;
    }
    let items = selected_items(state, &selected, &selection["masterItemIds"])?;
    if economic {
        let mut changes = selected.clone();
        if reset.is_some() {
            changes.remove("ownership");
        }
        apply_economy(&mut preview, &changes, &items)?;
    }
    let mut summary = summary(state, &selected, &confirmed);
    if reset.is_some() {
        for item in &mut summary {
            match item["category"].as_str() {
                Some("ownership") => {
                    item["after"] =
                        json!("初期キャラクターを新規配布し、リーダーとQuest編成を初期化する")
                }
                Some("party") => item["after"] = json!("初期編成に戻す"),
                _ => (),
            }
        }
    }
    if let Some(reset) = reset.filter(|_| !selected.contains("ownership")) {
        let before = state["owned_characters"]
            .as_array()
            .ok_or("Invalid Quest inventory")?;
        let after = reset["economy"]["owned_characters"]
            .as_array()
            .ok_or("Invalid Quest inventory")?;
        let duplicates: Vec<_> = before.iter().zip(after).filter(|(old, new)| old != new)
            .map(|(old, _)| json!({"instance":old["owned_instance_id"],"character":old["character_id"]})).collect();
        if !duplicates.is_empty() {
            summary.push(json!({"category":"party","label":"重複した初期キャラクター","after":"最初の取得個体を残し重複個体を削除する","count":duplicates.len(),"targets":duplicates}));
        }
    }
    if !items.is_empty() {
        summary.retain(|entry| {
            !entry["category"]
                .as_str()
                .is_some_and(|name| name.starts_with("currency:"))
        });
        let targets: Vec<_> = items
            .iter()
            .map(|id| {
                let before = state["balances"][id.to_string()].as_u64().unwrap_or(0);
                json!({"item_id":id,"before":before})
            })
            .collect();
        summary.push(
            json!({"category":"currency","label":"オフラインItem残高","after":"残高を0にする",
            "count":items.len(),"targets":targets}),
        );
    }
    Ok(
        json!({"generation":generation,"selection":selection,"categories":selected,"files":confirmed,"summary":summary,"state":state,"party_reset_plan":reset}),
    )
}

fn checked_party_reset<'a>(
    state: &Value,
    selected: &BTreeSet<String>,
    reset: &'a Value,
) -> Result<Option<&'a Value>, &'static str> {
    if !reset.is_null()
        && selected.contains("ownership")
        && super::progress::has_progress_fields(state)
    {
        let new_economy = &reset["economy"];
        super::party_storage::verify_ownership_reset_party_journal(
            new_economy,
            &reset["party_payload"],
        )?;
        let mut preserved = new_economy.clone();
        for key in [
            "owned_characters",
            "next_owned_instance_id",
            "inventory_revision",
            "owned_unit_settings",
            super::party_storage::UNIT_SETTINGS_REVISION,
            "owned_sale_locks",
            "leader",
            "quest_helper",
        ] {
            preserved[key] = state[key].clone();
        }
        if preserved != *state {
            return Err("Ownership reset would change unrelated saved progress");
        }
        return Ok(Some(reset));
    }
    if !reset.is_null()
        && selected.contains("party")
        && !selected.contains("ownership")
        && super::progress::has_progress_fields(state)
    {
        super::party_storage::verify_placement_reset_party_journal(
            &reset["economy"],
            &reset["party_payload"],
        )?;
        let members = reset["party_payload"]["parties"][0]["members"]
            .as_array()
            .ok_or("Invalid initial Quest party")?;
        let characters = members
            .iter()
            .map(|member| {
                member["character_id"]
                    .as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .ok_or("Invalid initial Quest Character")
            })
            .collect::<Result<BTreeSet<_>, _>>()?;
        if super::party_storage::remove_duplicate_initial_characters(state, &characters)?
            != reset["economy"]
        {
            return Err("Quest party reset would change unrelated saved progress");
        }
        return Ok(Some(reset));
    }
    require_party_reset_available(state, selected)?;
    Ok(None)
}
fn summary(state: &Value, selected: &BTreeSet<String>, confirmed: &[Value]) -> Vec<Value> {
    options()
        .as_array()
        .unwrap()
        .iter()
        .filter(|o| selected.contains(o["id"].as_str().unwrap()))
        .map(|o| {
            let kind = o["id"].as_str().unwrap();
            let count = match kind {
                "ownership" => state["owned_characters"]
                    .as_array()
                    .map_or(0, |a| a.iter().filter(|v| v["owned_instance_id"] != 0).count()),
                "history" => state["results"].as_object().map_or(0, |o| o.len()),
                "checkpoint" if !state[super::storage::QUEST_CHECKPOINT].is_null() => 1,
                "episode" => state["episode_pt_by_character_id"].as_object().map_or(0, |o| o.len()),
                s if s.starts_with("currency:") => 1,
                _ => confirmed.iter().filter(|f| f["category"] == kind).count(),
            };
            let targets = match kind {
                "ownership" => json!(state["owned_characters"].as_array().unwrap().iter().filter(|v| v["owned_instance_id"] != 0).map(|v|json!({"instance":v["owned_instance_id"],"character":v["character_id"]})).collect::<Vec<_>>()),
                "history" => json!(state["results"].as_object().unwrap().keys().collect::<Vec<_>>()),
                "episode" => json!(state["episode_pt_by_character_id"].as_object().unwrap().keys().collect::<Vec<_>>()),
                s if s.starts_with("currency:") => json!([s.strip_prefix("currency:").unwrap()]),
                _ => json!([]),
            };
            json!({"category":kind,"label":o["label"],"after":o["after"],"count":count,"targets":targets})
        })
        .collect()
}
pub fn commit(
    mut state: Value,
    mut control: Value,
    confirmed: &Value,
    current: &Value,
) -> Result<Value, &'static str> {
    if confirmed != current
        || confirmed["state"] != state
        || confirmed["generation"] != control["generation"]
    {
        return Err("Data changed; confirm the deletion again");
    }
    available(&state)?;
    if !control["pending"].is_null() {
        return Err("Deletion already in progress");
    }
    let selected = categories(&confirmed["categories"])?;
    let progress_reset = is_progress_reset(&confirmed["selection"], &selected)?;
    let reset = if progress_reset {
        None
    } else {
        checked_party_reset(&state, &selected, &confirmed["party_reset_plan"])?
    };
    let generation = counter(&control["generation"])?;
    let next_generation = generation + 1;
    let id = counter(&control["next_operation_id"])?;
    if id == 0 {
        return Err("Invalid deletion operation ID");
    }
    let duplicate_inventory_reset = reset.is_some_and(|reset| {
        !selected.contains("ownership")
            && reset["economy"]["inventory_revision"] != state["inventory_revision"]
    });
    if progress_reset {
        state = prepare_progress_reset(&state)?;
    } else if !state.is_null() {
        let mut changes = selected.clone();
        if let Some(reset) = reset {
            state = reset["economy"].clone();
            changes.remove("ownership");
        }
        if selected.contains("history") {
            require_defeat_history_ready(&state, &confirmed["selection"])?;
            super::progress::clear_story_recovery_for_history(&mut state, generation)?;
        }
        let items = selected_items(&state, &selected, &confirmed["selection"]["masterItemIds"])?;
        if selected.contains("checkpoint") {
            clear_checkpoint(&mut state);
        }
        super::progress::advance_story_recovery_generation(&mut state, generation, next_generation);
        apply_economy(&mut state, &changes, &items)?;
    }
    control["generation"] = json!(next_generation);
    control["next_operation_id"] = json!(id + 1);
    control["pending"] = json!({"id":id,"categories":selected,"files":confirmed["files"],"completed":[],"inventory_synced":!selected.contains("ownership") && !duplicate_inventory_reset});
    if duplicate_inventory_reset {
        control["pending"]["duplicate_inventory_reset"] = json!(true);
    }
    if let Some(reset) = reset {
        control["pending"]["party_reset"] = reset["party_payload"].clone();
    }
    if progress_reset {
        control["pending"]["progress_reset"] = json!(true);
    }
    Ok(json!({"state":state,"control":control}))
}
