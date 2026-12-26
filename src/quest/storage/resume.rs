use super::{
    QUEST_CHECKPOINT, QUEST_DISPLAY_PENDING, RETURN_CANDIDATE, allocatable_run_id, count, integer,
    pending, rewards,
};
use crate::quest::{checkpoint, party, party_storage, progress};
use serde_json::{Value, json};

pub(crate) const UNSUPPORTED_CHECKPOINT_SCHEMA: &str =
    "Unsupported checkpoint schema; saved data was preserved";

const DEFEAT_CONFIRMATION: &str = "defeat_confirmation";
const RESUME_CONFIRMATION: &str = "resume_confirmation";
pub(super) const PAID_CONTINUE: &str = "paid_continue";

fn parse_checkpoint(text: &Value) -> Result<Value, &'static str> {
    crate::serialization::json::parse(text.as_str().ok_or("不正な再開データです")?)
        .map_err(|_| "再開データが破損しています。保存データを保持しました。")
}

pub(super) fn validate_current_checkpoint(
    snapshot: &Value,
    version: Option<u64>,
) -> Result<(), &'static str> {
    if version != Some(u64::from(checkpoint::SCHEMA_VERSION)) {
        return Err(UNSUPPORTED_CHECKPOINT_SCHEMA);
    }
    checkpoint::validate_scheduling(snapshot)?;
    if snapshot.get("quest_helper").is_some() {
        return Err(checkpoint::HELPER_FIXED_STATS_UNAVAILABLE);
    }
    Ok(())
}

fn validate_playable_checkpoint(
    snapshot: &Value,
    version: Option<u64>,
) -> Result<(), &'static str> {
    validate_current_checkpoint(snapshot, version)?;
    snapshot["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .filter(|&id| crate::quest::categories::has_supported_quest_id_format(id))
        .ok_or("保存済みWaveのQuest IDが不正です。保存データは保持されています。")?;
    Ok(())
}

fn issued_checkpoint_run(state: &Value, snapshot: &Value) -> Result<u64, &'static str> {
    count(&snapshot["quest_run_id"])
        .filter(|run| *run < integer(&state["next_run_id"]).unwrap_or(0))
        .ok_or("未採番のQuestRunIDです")
}

pub(super) fn retry_snapshot(
    state: &Value,
    text: &Value,
    target: &Value,
) -> Result<(Value, u64), &'static str> {
    let snapshot = parse_checkpoint(text)?;
    validate_current_checkpoint(&snapshot, snapshot["schema_version"].as_u64())?;
    let run = count(&snapshot["quest_run_id"]).ok_or("Invalid saved Quest run")?;
    let next_run = allocatable_run_id(state)
        .filter(|next| run < *next)
        .ok_or("Invalid Quest run counter")?;
    let applied = rewards::validated_applied_runs(state)?;
    if super::results(state)?.contains_key(&next_run.to_string()) {
        return Err("再挑戦用のQuestRunIDに結果または報酬が既に保存されています。");
    }
    let defeated = &state["results"][run.to_string()];
    if snapshot["quest_run_id"] != target["quest_run_id"]
        || snapshot["quest_id"] != target["quest_id"]
        || snapshot["resume_wave_index"] != target["wave_index"]
        || pending(state)?
        || applied.contains(&run)
        || defeated["quest_run_id"].as_u64() != Some(run)
        || defeated["result_finalized"] != true
        || defeated["outcome"] != "defeat"
        || defeated["quest_id"] != target["quest_id"]
        || defeated["wave_index"] != target["wave_index"]
    {
        return Err("保存したWaveが再挑戦対象と一致しません。");
    }
    Ok((snapshot, next_run))
}

fn check_checkpoint_successor(
    text: &Value,
    next: &Value,
    previous_text: &Value,
) -> Result<(), &'static str> {
    let next_wave = next["resume_wave_index"]
        .as_u64()
        .ok_or("Invalid Wave index")?;
    if previous_text.is_null() {
        return if next_wave == 1 {
            Ok(())
        } else {
            Err("最初のWaveの保存データがありません")
        };
    }
    let previous = parse_checkpoint(previous_text)?;
    checkpoint::validate_scheduling(&previous)?;
    if previous["schema_version"] != next["schema_version"]
        || previous["quest_run_id"] != next["quest_run_id"]
        || previous["quest_id"] != next["quest_id"]
    {
        return Err("別のQuestの再開データを保持しました");
    }
    let previous_wave = previous["resume_wave_index"]
        .as_u64()
        .ok_or("Invalid saved Wave index")?;
    if previous_text == text {
        return Ok(());
    }
    if previous_wave.checked_add(1) != Some(next_wave) {
        return Err("保存済みのWaveから順番どおりに進んでいません");
    }
    for key in [
        "quest_initial_seed",
        "formation_fingerprint_sha256",
        "quest_definition_fingerprint_sha256",
        "calculation_master_fingerprints",
        "display_metadata_fingerprints",
        "party_snapshot",
        "party_revision",
        "wave_plans",
    ] {
        if previous.get(key).is_none() || previous[key] != next[key] {
            return Err("Quest開始時に固定した情報が保存済みデータと一致しません");
        }
    }
    if previous.get("quest_helper") != next.get("quest_helper") {
        return Err("Quest開始時に固定した助っ人が一致しません");
    }
    checkpoint::validate_drop_carryover(&previous, next)
}

pub(super) fn recovery(state: &Value, a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    let run = issued_checkpoint_run(state, &snapshot)?;
    let result = super::results(state)?.get(&run.to_string());
    if let Some(saved) = state.get(QUEST_CHECKPOINT) {
        let context = &state[progress::QUEST_RETURN_PENDING];
        if saved != &a[0]
            || (result.is_none_or(|entry| entry["outcome"] == "defeat")
                && (context["run_id"] != run
                    || context["quest_id"] != snapshot["quest_id"]
                    || a.get(1)
                        .is_some_and(|generation| context["generation"] != *generation)))
        {
            return Err("保存済みの再開データと帰還記録が一致しません。".into());
        }
    }
    let run_is_applied = rewards::validated_applied_runs(state)?.contains(&run);
    if result.is_none() && run_is_applied {
        return Err("Deleted completed Quest cannot resume".into());
    }
    let answer = if let Some(result) = result {
        if result["result_finalized"] != true {
            return Err("Quest結果の確定状態が不正です。保存データを保持しました。".into());
        }
        if result["quest_run_id"].as_u64() != Some(run) {
            return Err("確定した結果と再開データのQuestRunIDが一致しません。".into());
        }
        if snapshot["quest_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .is_none()
            || snapshot["quest_id"] != result["quest_id"]
        {
            return Err("確定した結果と再開データのQuest IDが一致しません。".into());
        }
        if result["outcome"] == "defeat" {
            if rewards::is_unacknowledged(result) {
                return Err(
                    "敗北結果に報酬の受取記録があります。保存データを保持しました。".into(),
                );
            }
            if snapshot["resume_wave_index"] != result["wave_index"] {
                return Err("確定した敗北結果と再開データのWaveが一致しません。".into());
            }
            validate_current_checkpoint(&snapshot, snapshot["schema_version"].as_u64())?;
            json!({"kind":DEFEAT_CONFIRMATION,"result":result,"checkpoint":a[0],
                "wave_index":snapshot["resume_wave_index"],"party":{
                "schema_version":party::SCHEMA_VERSION,"revision":snapshot["party_revision"],
                "formation_id":snapshot["party_snapshot"]["formation_id"],"members":snapshot["party_snapshot"]["members"]
            }})
        } else if result["reward_applied"] == true {
            let verified = rewards::read_applied_reward(state, &snapshot["quest_run_id"], false)?;
            json!({"kind":"completed","result":verified})
        } else {
            rewards::validate_history_reward(result)?;
            if run_is_applied {
                return Err("Quest result does not match the applied Run ledger".into());
            }
            json!({"kind":"completed","result":result})
        }
    } else {
        let version = snapshot["schema_version"]
            .as_u64()
            .ok_or("再開データが破損しています。保存データを保持しました。")?;
        validate_playable_checkpoint(&snapshot, Some(version))?;
        json!({"kind":RESUME_CONFIRMATION,"checkpoint":a[0],"wave_index":snapshot["resume_wave_index"]})
    };
    Ok(answer)
}

pub(super) fn can_save(state: &Value, a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    validate_playable_checkpoint(&snapshot, snapshot["schema_version"].as_u64())?;
    let run = issued_checkpoint_run(state, &snapshot)?;
    if pending(state)?
        || rewards::validated_applied_runs(state)?.contains(&run)
        || super::results(state)?.contains_key(&run.to_string())
    {
        return Err("確定したQuest結果があるため戦闘データを更新できません".into());
    }
    check_checkpoint_successor(&a[0], &snapshot, &a[1])?;
    Ok(Value::Null)
}

pub(super) fn matches_checkpoint(a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    validate_current_checkpoint(&snapshot, snapshot["schema_version"].as_u64())?;
    let run = count(&a[1]).ok_or("不正なQuestRunIDです")?;
    if count(&snapshot["quest_run_id"]) != Some(run)
        || (!a[2].is_null()
            && (snapshot["quest_id"]
                .as_u64()
                .is_none_or(|id| u32::try_from(id).is_err())
                || count(&snapshot["resume_wave_index"])
                    .is_none_or(|index| u32::try_from(index).is_err())
                || snapshot["quest_id"] != a[2]["quest_id"]
                || snapshot["resume_wave_index"] != a[2]["wave_index"]))
    {
        return Err("別のQuestの保存データです".into());
    }
    Ok(Value::Null)
}

pub(super) fn save_run_checkpoint(state: &mut Value, a: &Value) -> Result<Value, String> {
    let previous = &state[QUEST_CHECKPOINT];
    can_save(state, &json!([a[0], previous]))?;
    let snapshot = parse_checkpoint(&a[0])?;
    let run = issued_checkpoint_run(state, &snapshot)?;
    let generation = integer(&a[1]).ok_or("Invalid deletion generation")?;
    if previous.is_null() {
        let candidate = &state[RETURN_CANDIDATE];
        if a[2] != snapshot["quest_id"]
            || candidate["run_id"] != run
            || candidate["quest_id"] != a[2]
            || candidate["generation"] != generation
            || state["next_run_id"] != run + 1
        {
            return Err("出撃準備と再開データが一致しません。".into());
        }
        let party_id = if a[3].is_null() {
            None
        } else {
            Some(
                count(&a[3])
                    .filter(|&id| id <= u64::from(party_storage::SAVED_PARTY_COUNT))
                    .ok_or("Invalid committed Quest party ID")?,
            )
        };
        if !progress::clear_story_viewing_after_start_for_party(
            state, generation, party_id, &snapshot,
        )? {
            state[progress::QUEST_RETURN_PENDING] = state[RETURN_CANDIDATE].take();
        }
        state[RETURN_CANDIDATE] = Value::Null;
        if let Some(id) = party_id {
            state["last_quest_party_id"] = json!(id);
        }
    } else if !a[2].is_null() && previous != &a[0] {
        return Err("別の出撃開始が確定しています。".into());
    }
    let context = &state[progress::QUEST_RETURN_PENDING];
    if context["run_id"] != run
        || context["quest_id"] != snapshot["quest_id"]
        || context["generation"] != generation
    {
        return Err("帰還記録と再開データが一致しません。".into());
    }
    state[QUEST_CHECKPOINT] = a[0].clone();
    Ok(snapshot["resume_wave_index"].clone())
}

pub(super) fn cancel_preparation(state: &mut Value) -> Result<Value, String> {
    let candidate = &state[RETURN_CANDIDATE];
    if candidate.is_null() {
        return Ok(Value::Null);
    }
    if !state[QUEST_CHECKPOINT].is_null() || !state[progress::QUEST_RETURN_PENDING].is_null() {
        return Err("開始済みのQuestを保持しました。".into());
    }
    if let Some(id) = candidate.get("run_id") {
        let run = count(id).ok_or("不正なQuestRunIDです")?;
        if run >= integer(&state["next_run_id"]).ok_or("Invalid Quest run counter")?
            || super::results(state)?.contains_key(&run.to_string())
            || rewards::validated_applied_runs(state)?.contains(&run)
        {
            return Err("開始候補とQuestの保存状態が一致しません。".into());
        }
        if state[QUEST_DISPLAY_PENDING]["quest_run_id"] == run {
            state[QUEST_DISPLAY_PENDING] = Value::Null;
        }
    }
    state[RETURN_CANDIDATE] = Value::Null;
    Ok(Value::Null)
}

pub(super) fn remove_run_checkpoint(state: &mut Value, a: &Value) -> Result<Value, String> {
    if state[QUEST_CHECKPOINT] != a[0] || a[0].is_null() {
        return Err("再開データが更新されました。".into());
    }
    let snapshot = parse_checkpoint(&a[0])?;
    let run = issued_checkpoint_run(state, &snapshot)?;
    if a[1] != run || !state["quest_entry_pending"].is_null() {
        return Err("別のQuestの保存データです".into());
    }
    if a[2] == true {
        if pending(state)? {
            return Err("先にQuestの報酬を確認してください".into());
        }
        matches_checkpoint(&json!([a[0], run, a[3]]))?;
    } else {
        rewards::read_applied_reward(state, &a[1], false)?;
    }
    let context = &state[progress::QUEST_RETURN_PENDING];
    if !context.is_null() {
        if context["run_id"] != run
            || context["quest_id"] != snapshot["quest_id"]
            || context["generation"] != a[4]
        {
            return Err("別のQuestの帰還記録を保持しました。".into());
        }
        state[progress::QUEST_RETURN_PENDING] = Value::Null;
    }
    if state[QUEST_DISPLAY_PENDING]["quest_run_id"] == run {
        state[QUEST_DISPLAY_PENDING] = Value::Null;
    }
    state[QUEST_CHECKPOINT] = Value::Null;
    Ok(Value::Null)
}

pub fn recovery_action(
    action: &str,
    recovery: &Value,
    observed_digest: Option<&str>,
    expected_digest: &Value,
) -> Result<Value, &'static str> {
    let matches_digest = observed_digest.is_some_and(|digest| expected_digest == digest);
    match action {
        "retry" if matches_digest => match recovery["kind"].as_str() {
            Some(DEFEAT_CONFIRMATION | PAID_CONTINUE) => {
                let mut identity = recovery["result"]
                    .as_object()
                    .cloned()
                    .ok_or("再挑戦する保存データが更新されました。")?;
                if let Some(party) = recovery.get("party") {
                    identity.insert("party".into(), party.clone());
                }
                Ok(Value::Object(identity))
            }
            _ => Err("再挑戦する保存データが更新されました。"),
        },
        "retry" => Err("再挑戦する保存データが更新されました。"),
        "resume" if matches_digest && recovery["kind"] == RESUME_CONFIRMATION => {
            Ok(recovery["checkpoint"].clone())
        }
        "resume" => Err("保存データが更新されました。再試行して確認してください。"),
        _ => Err("Unknown Quest recovery action"),
    }
}
