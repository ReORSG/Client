use super::reward_capacity::{amount_shortage, offline_balance, validate_saved_balances};
use super::{
    MAX_SAFE, count, episode_points, episode_reward_increment, integer, quest_clear_key,
    quest_cleared, results,
};
use crate::quest::data::MAX_DROP_SLOTS;
use crate::quest::reward_totals::{GOLD_ITEM_ID, checked_reward_sum};
use crate::serialization::value::incrementable_safe_u64;
use game_logic::formation::MAX_PARTY_SIZE;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

type ItemTotals = BTreeMap<u64, u64>;
const EPISODE_PARTICIPANT_LIMIT_ISSUE: &str = "episode_participant_limit_exceeded";

struct RecoveryPlan {
    reductions: Value,
    item_totals: ItemTotals,
}

fn reward_totals(fixed: &Value, drops: &Value, gold: &Value) -> Result<ItemTotals, &'static str> {
    let error = "不正な報酬明細です";
    let fixed = fixed.as_array().ok_or(error)?;
    if fixed.len() > crate::quest::MAX_FIXED_CLEAR_REWARDS {
        return Err("固定初回報酬が複数明細あります。保存済みの結果は保全されています。");
    }
    let drops = drops
        .as_array()
        .filter(|drops| drops.len() <= MAX_DROP_SLOTS)
        .ok_or(error)?;
    let lines = fixed
        .iter()
        .chain(drops)
        .map(|item| (item, false))
        .chain((!gold.is_null()).then_some((gold, true)));
    let mut totals = ItemTotals::new();
    let mut exceeds_limit = false;
    for (line, is_gold) in lines {
        let id = count(&line["item_id"]).ok_or(error)?;
        if id > u64::from(u32::MAX) || (id == u64::from(GOLD_ITEM_ID)) != is_gold {
            return Err(error);
        }
        let amount = count(&line["count"]).ok_or(error)?;
        // A malformed line takes precedence over a total that exceeds the limit.
        if !exceeds_limit {
            let total = totals.entry(id).or_default();
            // Item total = sum of its awarded lines.
            if let Some(sum) = checked_reward_sum(*total, amount) {
                *total = sum;
            } else {
                exceeds_limit = true;
            }
        }
    }
    if exceeds_limit {
        Err("Quest reward total exceeds the amount limit")
    } else {
        Ok(totals)
    }
}

fn validate_gold_breakdown(value: Option<&Value>) -> Result<(), &'static str> {
    let Some(value) = value else { return Ok(()) };
    let invalid = "Invalid Quest Gold breakdown";
    if value.as_object().is_none_or(|fields| fields.len() != 3) {
        return Err(invalid);
    }
    // The unmodified amount is the sum of the three breakdown components.
    let total = ["enemy", "fixed", "drop"]
        .into_iter()
        .try_fold(0, |total, key| {
            integer(&value[key])
                .map(|amount| total + amount)
                .ok_or(invalid)
        })?;
    if total > MAX_SAFE {
        return Err(invalid);
    }
    Ok(())
}

pub(super) fn finalize(state: &mut Value, a: &Value) -> Result<Value, &'static str> {
    let run = count(&a[0]).ok_or("不正なQuest結果です")?;
    let quest_id = a[1]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("不正なQuest結果です")?;
    if run >= integer(&state["next_run_id"]).ok_or("不正なQuest結果です")? {
        return Err("不正なQuest結果です");
    }
    let key = run.to_string();
    let empty = json!({});
    let episode = a.get(4).unwrap_or(&empty);
    let gold = &a[5];
    let breakdown = a.get(6);
    validate_gold_breakdown(breakdown)?;
    let gross_episode = episode_points(episode)?;
    reward_totals(&a[2], &a[3], gold)?;
    let run_is_applied = validated_applied_runs(state)?.contains(&run);
    if let Some(existing) = results(state)?.get(&key) {
        if existing["quest_run_id"] != run
            || existing["result_finalized"] != true
            || existing["outcome"] == "defeat"
            || existing["quest_id"] != a[1]
            || existing["fixed_rewards"] != a[2]
            || existing["drops"] != a[3]
            || existing["gold_reward"] != *gold
            || existing.get("gold_breakdown") != breakdown
        {
            return Err("確定済み結果と一致しません");
        }
        validate_history_reward(existing)?;
        let received = existing["reward_applied"] == true;
        if run_is_applied != received || (received && !quest_cleared(state, &a[1])?) {
            return Err("Quest result does not match the applied Run ledger or clear flag");
        }
        let stored = existing.get("episode_pt_by_character_id").unwrap_or(&empty);
        // After receipt, the caller must replay the stored award because the cumulative points changed.
        if stored != episode && (received || *stored != capped_episodes(state, gross_episode)?) {
            return Err("確定済み結果と一致しません");
        }
        return Ok(if received {
            applied_reward_display(existing.clone())
        } else {
            existing.clone()
        });
    }
    if run_is_applied {
        return Err("Quest result was deleted; this Run is already applied");
    }
    if !crate::quest::categories::has_supported_quest_id_format(quest_id) {
        return Err("不正なQuest結果です");
    }
    if super::pending(state)? {
        return Err("A prior Quest reward must be confirmed");
    }
    validate_fixed_reward_eligibility(state, &a[1], &a[2], breakdown)?;
    let episode = capped_episodes(state, gross_episode)?;
    let episode_points_at_finalization: Map<_, _> = gross_episode
        .keys()
        .map(|id| (id.clone(), json!(saved_episode_points(state, id))))
        .collect();
    let mut result = json!({"quest_run_id":run,"quest_id":a[1],"result_finalized":true,"reward_applied":false,
        "reward_receipt_acknowledged":false,"fixed_rewards":a[2],"drops":a[3],
        "gold_reward":gold,"episode_pt_by_character_id":episode,
        "episode_participants":gross_episode.keys().collect::<Vec<_>>(),
        "episode_points_at_finalization":episode_points_at_finalization});
    if let Some(order) = a
        .get(7)
        .and_then(|value| participant_order(value, gross_episode))
    {
        result["episode_participant_order"] = json!(order);
    }
    if let Some(breakdown) = breakdown {
        result["gold_breakdown"] = breakdown.clone();
    }
    if let Some(context) = crate::quest::progress::take_story_quest_return(state, run, &a[1]) {
        result["return_context"] = context;
    }
    let display = &state[super::QUEST_DISPLAY_PENDING];
    if display["quest_run_id"] == run && display["quest_id"] == quest_id {
        if let Some(name) = display["quest_name"]
            .as_str()
            .filter(|name| !name.trim().is_empty())
        {
            result["quest_name"] = json!(name);
        }
        state
            .as_object_mut()
            .unwrap()
            .remove(super::QUEST_DISPLAY_PENDING);
    }
    state["results"][&key] = result.clone();
    Ok(result)
}

fn participant_order(value: &Value, participants: &Map<String, Value>) -> Option<Vec<u32>> {
    let order = serde_json::from_value::<Vec<u32>>(value.clone()).ok()?;
    let ids = order
        .iter()
        .map(u32::to_string)
        .collect::<std::collections::BTreeSet<_>>();
    (order.len() == participants.len()
        && ids.len() == order.len()
        && participants.keys().all(|id| ids.contains(id)))
    .then_some(order)
}

fn validate_fixed_reward_eligibility(
    state: &Value,
    quest: &Value,
    fixed: &Value,
    breakdown: Option<&Value>,
) -> Result<(), &'static str> {
    let has_progress = crate::quest::progress::has_progress_fields(state);
    let blocked = if has_progress {
        let quest_id = quest
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or("Invalid Quest ID")?;
        !crate::quest::progress::fixed_clear_reward_eligible(state, quest_id)?
    } else {
        quest_cleared(state, quest)?
    };
    if blocked
        && (!fixed.as_array().is_some_and(Vec::is_empty)
            || breakdown.is_some_and(|gold| gold["fixed"] != 0))
    {
        if has_progress {
            return Err("Quest is not eligible for fixed clear rewards");
        }
        return Err("Fixed clear rewards already granted for this Quest");
    }
    Ok(())
}

fn capped_episodes(state: &Value, gross: &Map<String, Value>) -> Result<Value, &'static str> {
    let mut awards = Map::new();
    if !gross.is_empty() {
        episode_points(&state["episode_pt_by_character_id"])?;
        for (id, amount) in gross {
            let amount = integer(amount).ok_or("Invalid Episode Pt details")?;
            let award = episode_reward_increment(saved_episode_points(state, id), amount);
            if award != 0 {
                awards.insert(id.clone(), json!(award));
            }
        }
    }
    Ok(Value::Object(awards))
}
pub(super) fn finalized_reward_totals(result: &Value) -> Result<ItemTotals, &'static str> {
    reward_totals(
        &result["fixed_rewards"],
        &result["drops"],
        &result["gold_reward"],
    )
}

pub(super) fn validate_history_reward(result: &Value) -> Result<(), &'static str> {
    let invalid = "不正なQuest履歴の受取状態または減額明細です";
    result["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("保存済みの報酬に不正なQuest IDがあります。")?;
    let applied = result["reward_applied"].as_bool().ok_or(invalid)?;
    let acknowledged = result["reward_receipt_acknowledged"]
        .as_bool()
        .ok_or(invalid)?;
    if acknowledged && !applied {
        return Err(invalid);
    }
    let totals = finalized_reward_totals(result)?;
    validate_gold_breakdown(result.get("gold_breakdown"))?;
    if let Some(points) = result.get("episode_pt_by_character_id") {
        episode_points(points)?;
    }
    if let Some(reductions) = result.get("recovery_reductions") {
        if !applied || reductions["quest_run_id"] != result["quest_run_id"] {
            return Err(invalid);
        }
        let recorded_revision = reductions.get("offline_balance_revision");
        if let Some(revision) = recorded_revision {
            // The receipt revision is the confirmed recovery plan's revision plus one.
            let next = incrementable_safe_u64(revision).ok_or(invalid)? + 1;
            if integer(&result["offline_balance_revision"]) != Some(next) {
                return Err(invalid);
            }
        }
        for (field, key) in [("items", "item_id"), ("episode", "character_id")] {
            let mut reduced_ids = BTreeSet::new();
            for entry in reductions[field].as_array().ok_or(invalid)? {
                let id = count(&entry[key])
                    .and_then(|id| u32::try_from(id).ok())
                    .ok_or(invalid)?;
                if !reduced_ids.insert(id) {
                    return Err(invalid);
                }
                let before = integer(&entry["before"]).ok_or(invalid)?;
                let reduction = count(&entry["reduction"])
                    .filter(|reduction| *reduction <= before)
                    .ok_or(invalid)?;
                if recorded_revision.is_some() {
                    let award = if field == "items" {
                        totals.get(&u64::from(id)).copied()
                    } else {
                        integer(&result["episode_pt_by_character_id"][id.to_string()])
                    }
                    .ok_or(invalid)?;
                    if reduction != amount_shortage(before, award) {
                        return Err(invalid);
                    }
                }
            }
        }
    }
    Ok(())
}

fn finalized_episode_points<'a>(
    result: &'a Value,
    state: &Value,
) -> Result<Option<&'a Map<String, Value>>, &'static str> {
    let awarded = result
        .get("episode_pt_by_character_id")
        .map(episode_points)
        .transpose()?
        .filter(|points| !points.is_empty());
    if awarded.is_some() || state.get("episode_pt_by_character_id").is_some() {
        episode_points(&state["episode_pt_by_character_id"])?;
    }
    Ok(awarded)
}

fn apply_finalized_amounts(
    state: &mut Value,
    result: &Value,
    item_totals: ItemTotals,
) -> Result<(), &'static str> {
    for (item_id, amount) in item_totals {
        let id = item_id.to_string();
        let before = offline_balance(state, item_id, &id)?;
        // New offline balance = committed balance + awarded quantity, bounded by JSON safe integers.
        let balance = checked_reward_sum(before, amount).ok_or("所持数の上限です")?;
        state["balances"][&id] = json!(balance);
    }
    if let Some(awarded) = finalized_episode_points(result, state)? {
        for (id, amount) in awarded {
            let before = saved_episode_points(state, id);
            // Character total = previous Episode Pt + this run's finalized Episode Pt.
            let amount = integer(amount).ok_or("Invalid Episode Pt details")?;
            let total = checked_reward_sum(before, amount)
                .ok_or("Episode Pt exceeds the safe integer limit")?;
            state["episode_pt_by_character_id"][id] = json!(total);
        }
    }
    Ok(())
}

fn saved_episode_points(state: &Value, id: &str) -> u64 {
    state["episode_pt_by_character_id"]
        .get(id)
        .and_then(integer)
        .unwrap_or(0)
}

fn allocated_reward_run(state: &Value, run: &Value) -> Option<u64> {
    let next = count(&state["next_run_id"])?;
    count(run).filter(|&id| id < next)
}

pub(super) fn receive(state: &mut Value, run: &Value) -> Result<Value, &'static str> {
    receive_with_reductions(state, run, None)
}

fn receive_with_reductions(
    state: &mut Value,
    run: &Value,
    recovery: Option<RecoveryPlan>,
) -> Result<Value, &'static str> {
    let requested_run = run;
    let run = allocated_reward_run(state, run).ok_or("確定したQuest結果がありません")?;
    let key = run.to_string();
    let result = &state["results"][&key];
    if result["quest_run_id"] != *requested_run
        || result["result_finalized"] != true
        || result["outcome"] == "defeat"
    {
        return Err("確定したQuest結果がありません");
    }
    if result["reward_applied"] == true {
        return read_applied_reward(state, requested_run, false);
    }
    validate_history_reward(result)?;
    if validated_applied_runs(state)?.contains(&run) {
        return Err("Quest Run reward was already applied");
    }
    validate_saved_balances(state)?;
    validate_fixed_reward_eligibility(
        state,
        &result["quest_id"],
        &result["fixed_rewards"],
        result.get("gold_breakdown"),
    )?;
    let flag = quest_clear_key(&result["quest_id"])?;
    let mut result = result.clone();
    let (totals, reductions) = match recovery {
        Some(plan) => (plan.item_totals, Some(plan.reductions)),
        None => (finalized_reward_totals(&result)?, None),
    };
    let awards = finalized_episode_points(&result, state)?;
    let mut participants: std::collections::BTreeSet<_> = awards
        .into_iter()
        .flat_map(|points| points.iter())
        .filter_map(|(id, amount)| (integer(amount).unwrap_or(0) > 0).then_some(id.as_str()))
        .collect();
    // A display-only participant list must not stop receipt of the finalized awards.
    let mut display_issue = match result.get("episode_participants") {
        None => Some("missing_participants"),
        Some(saved) => match saved.as_array() {
            None => Some("invalid_participants"),
            Some(saved) => {
                let mut valid = true;
                let mut listed = BTreeSet::new();
                for entry in saved {
                    match entry.as_str().filter(|id| valid_episode_character_id(id)) {
                        Some(id) => {
                            valid &= listed.insert(id);
                        }
                        None => valid = false,
                    }
                }
                valid &= participants.is_subset(&listed);
                participants.extend(listed);
                (!valid).then_some("invalid_participants")
            }
        },
    };
    let mut episode_summary = Map::new();
    if participants.len() > MAX_PARTY_SIZE {
        display_issue = Some(EPISODE_PARTICIPANT_LIMIT_ISSUE);
        participants.clear();
    } else if !participants.is_empty() && state.get("episode_pt_by_character_id").is_none() {
        display_issue = Some("missing_episode_totals");
        participants.clear();
    }
    for id in participants {
        let before = saved_episode_points(state, id);
        episode_summary.insert(
            id.to_owned(),
            json!({"previous_points":before,"previous_level":super::displayed_episode_level(before)}),
        );
    }
    apply_finalized_amounts(state, &result, totals)?;
    for (id, entry) in &mut episode_summary {
        let points = saved_episode_points(state, id);
        entry["points"] = json!(points);
        entry["level"] = json!(super::displayed_episode_level(points));
    }
    result["episode_summary"] = json!(episode_summary);
    if let Some(issue) = display_issue {
        result["episode_display_issue"] = json!(issue);
    }
    // Next balance revision = stored revision + 1.
    let revision =
        incrementable_safe_u64(&state["offline_balance_revision"]).ok_or("保存世代の上限です")? + 1;
    state["offline_balance_revision"] = json!(revision);
    result["offline_balance_revision"] = json!(revision);
    result["reward_applied"] = json!(true);
    if let Some(reductions) = reductions {
        result["recovery_reductions"] = reductions;
    }
    state["results"][key] = result.clone();
    state["quest_clear_flags"][flag] = json!(true);
    state["applied_runs"]
        .as_array_mut()
        .ok_or("Invalid applied Run ledger")?
        .push(json!(run));
    Ok(applied_reward_display(result))
}
pub(super) fn recovery_plan(state: &Value, run: &Value) -> Result<Value, &'static str> {
    Ok(build_recovery_plan(state, run)?.map_or(Value::Null, |plan| plan.reductions))
}

fn build_recovery_plan(state: &Value, run: &Value) -> Result<Option<RecoveryPlan>, &'static str> {
    let id = allocated_reward_run(state, run).ok_or("Invalid reward Run")?;
    let result = &state["results"][id.to_string()];
    let revision =
        incrementable_safe_u64(&state["offline_balance_revision"]).ok_or("保存世代の上限です")?;
    if result["quest_run_id"] != *run
        || result["outcome"] == "defeat"
        || result["result_finalized"] != true
        || result["reward_applied"] != false
        || validated_applied_runs(state)?.contains(&id)
    {
        return Err("受取待ちのQuest結果がありません");
    }
    validate_history_reward(result)?;
    validate_saved_balances(state)?;
    validate_fixed_reward_eligibility(
        state,
        &result["quest_id"],
        &result["fixed_rewards"],
        result.get("gold_breakdown"),
    )?;
    let mut items = Vec::new();
    let item_totals = finalized_reward_totals(result)?;
    for (&id, &delta) in &item_totals {
        let before = offline_balance(state, id, &id.to_string())?;
        let reduction = amount_shortage(before, delta);
        if reduction > 0 {
            items.push(json!({"item_id":id,"before":before,"reduction":reduction}));
        }
    }
    let mut episode = Vec::new();
    if let Some(points) = finalized_episode_points(result, state)? {
        for (id, delta) in points {
            let before = saved_episode_points(state, id);
            let reduction =
                amount_shortage(before, integer(delta).ok_or("Invalid Episode Pt details")?);
            if reduction > 0 {
                episode.push(
                    json!({"character_id":id.parse::<u32>().map_err(|_| "Invalid Character ID")?,
                        "before":before,"reduction":reduction}),
                );
            }
        }
    }
    if items.is_empty() && episode.is_empty() {
        return Ok(None);
    }
    Ok(Some(RecoveryPlan {
        reductions: json!({"quest_run_id":id,"offline_balance_revision":revision,"items":items,"episode":episode}),
        item_totals,
    }))
}

pub(super) fn receive_recovered(
    state: &mut Value,
    run: &Value,
    confirmed: &Value,
) -> Result<Value, &'static str> {
    let key = count(run).ok_or("Invalid reward Run")?.to_string();
    if state["results"][&key]["reward_applied"] == true {
        return receive(state, run);
    }
    let plan = match build_recovery_plan(state, run) {
        Ok(Some(plan)) if &plan.reductions == confirmed => plan,
        Ok(_) => return Ok(json!({"recovery_plan_changed":true})),
        Err(reason) => return Ok(json!({"read_only":true,"reason":reason})),
    };
    for (field, id_field, balances) in [
        ("items", "item_id", "balances"),
        ("episode", "character_id", "episode_pt_by_character_id"),
    ] {
        for entry in plan.reductions[field]
            .as_array()
            .ok_or("Invalid reward recovery plan")?
        {
            let id = integer(&entry[id_field]).ok_or("Invalid reward recovery ID")?;
            let before = integer(&entry["before"]).ok_or("Invalid reward recovery balance")?;
            let reduction =
                count(&entry["reduction"]).ok_or("Invalid reward recovery reduction")?;
            // The only deduction is the revalidated and confirmed shortage for that amount.
            state[balances][id.to_string()] = json!(
                before
                    .checked_sub(reduction)
                    .ok_or("Invalid reward recovery reduction")?
            );
        }
    }
    receive_with_reductions(state, run, Some(plan))
}

pub(super) fn acknowledge(state: &mut Value, run: &Value) -> Result<Value, &'static str> {
    let error = "先に報酬を受け取ってください";
    let key = count(run).ok_or(error)?.to_string();
    if state["results"][&key]["reward_applied"] != true {
        return Err(error);
    }
    let mut result = verified_applied_reward(state, run, false)?.clone();
    result["reward_receipt_acknowledged"] = json!(true);
    state["results"][&key] = result.clone();
    Ok(applied_reward_display(result))
}

pub(super) fn read_applied_reward(
    state: &Value,
    run: &Value,
    require_acknowledgment: bool,
) -> Result<Value, &'static str> {
    Ok(applied_reward_display(
        verified_applied_reward(state, run, require_acknowledgment)?.clone(),
    ))
}

fn verified_applied_reward<'a>(
    state: &'a Value,
    run: &Value,
    require_acknowledgment: bool,
) -> Result<&'a Value, &'static str> {
    let error = "このQuest報酬は既に更新されました。";
    let id = allocated_reward_run(state, run).ok_or(error)?;
    let result = results(state)?.get(&id.to_string()).ok_or(error)?;
    if result["quest_run_id"] != *run
        || result["result_finalized"] != true
        || result["outcome"] == "defeat"
        || result["reward_applied"] != true
        || !validated_applied_runs(state)?.contains(&id)
        || !quest_cleared(state, &result["quest_id"])?
        || (require_acknowledgment && result["reward_receipt_acknowledged"] != true)
    {
        return Err(error);
    }
    validate_history_reward(result)?;
    Ok(result)
}

fn applied_reward_display(mut result: Value) -> Value {
    // Level-up evidence is derived from the validated receipt, never from a saved display flag.
    if let Some(fields) = result.as_object_mut() {
        fields.remove("episode_level_ups");
    }
    let participant_limit_reported =
        result["episode_display_issue"] == EPISODE_PARTICIPANT_LIMIT_ISSUE;
    let awards = result.get("episode_pt_by_character_id").cloned();
    let fixed_participants = episode_points(&result["episode_points_at_finalization"])
        .ok()
        .map(|participants| participants.keys().cloned().collect::<BTreeSet<_>>());
    let Some(summary) = result["episode_summary"].as_object_mut() else {
        if let Some(fields) = result.as_object_mut() {
            fields.remove("episode_summary");
        }
        result["episode_display_issue"] = json!("missing_episode_totals");
        return result;
    };
    let entries = summary.len();
    if entries > MAX_PARTY_SIZE || (entries == 0 && participant_limit_reported) {
        if let Some(fields) = result.as_object_mut() {
            fields.remove("episode_summary");
        }
        result["episode_display_issue"] = json!(EPISODE_PARTICIPANT_LIMIT_ISSUE);
        return result;
    }
    let mut invalid_previous = false;
    summary.retain(|id, row| {
        let Some(points) = integer(&row["points"]) else {
            return false;
        };
        if !valid_episode_character_id(id)
            || fixed_participants
                .as_ref()
                .is_some_and(|participants| !participants.contains(id))
        {
            return false;
        }
        row["level"] = json!(super::displayed_episode_level(points));
        let previous = integer(&row["previous_points"]).filter(|&before| {
            // The receipt stores the post-deduction balance before adding this Run's award.
            points.checked_sub(before).is_some_and(|increase| {
                awards
                    .as_ref()
                    .is_none_or(|awards| increase == integer(&awards[id]).unwrap_or(0))
            })
        });
        if let Some(previous) = previous {
            row["previous_level"] = json!(super::displayed_episode_level(previous));
        } else if let Some(fields) = row.as_object_mut() {
            invalid_previous |= fixed_participants.is_some();
            invalid_previous |= fields.remove("previous_points").is_some();
            invalid_previous |= fields.remove("previous_level").is_some();
        }
        true
    });
    let invalid_totals = summary.len() != entries
        || invalid_previous
        || fixed_participants
            .as_ref()
            .is_some_and(|participants| participants.len() != summary.len());
    let invalid_order = result
        .get("episode_participant_order")
        .is_some_and(|order| {
            let summary = result["episode_summary"].as_object().unwrap();
            participant_order(order, summary).is_none()
        });
    if invalid_order && let Some(fields) = result.as_object_mut() {
        fields.remove("episode_participant_order");
    }
    let summary = result["episode_summary"].as_object().unwrap();
    let ordered =
        participant_order(&result["episode_participant_order"], summary).unwrap_or_else(|| {
            summary
                .keys()
                .filter_map(|id| id.parse::<u32>().ok())
                .collect()
        });
    let level_ups: Vec<_> = ordered
        .into_iter()
        .filter_map(|id| {
            let row = &summary[&id.to_string()];
            let before = row["previous_level"].as_u64()?;
            let after = row["level"].as_u64()?;
            (after > before).then_some(id)
        })
        .collect();
    result["episode_level_ups"] = json!(level_ups);
    if invalid_totals {
        result["episode_display_issue"] = json!("invalid_episode_totals");
    } else if invalid_order {
        result["episode_display_issue"] = json!("invalid_participants");
    }
    result
}

fn valid_episode_character_id(id: &str) -> bool {
    crate::serialization::json::canonical_u32(id).is_ok_and(|id| id != u32::MAX)
}

pub(super) fn is_unacknowledged(result: &Value) -> bool {
    if result["outcome"] == "defeat" {
        return result["reward_applied"] == true || result["reward_receipt_acknowledged"] == true;
    }
    // A confirmation without a persisted receipt still requires recovery validation.
    result["reward_receipt_acknowledged"] != true || result["reward_applied"] != true
}

pub(super) fn validated_applied_runs(state: &Value) -> Result<BTreeSet<u64>, &'static str> {
    let results = results(state)?;
    let ledger = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    let mut applied_runs = BTreeSet::new();
    for run in ledger {
        let id = allocated_reward_run(state, run)
            .ok_or("Unallocated Run ID in applied reward ledger")?;
        if !applied_runs.insert(id) {
            return Err("Duplicate Run ID in applied reward ledger");
        }
        if results
            .get(&id.to_string())
            .is_some_and(|result| result["outcome"] == "defeat")
        {
            return Err("確定した敗北結果が報酬適用台帳と一致しません。保存データを保持しました。");
        }
    }
    let clear_flags = super::quest_clear_flags(state)?;
    for (key, result) in results
        .iter()
        .filter(|(_, result)| result["reward_applied"] == true)
    {
        if !allocated_reward_run(state, &result["quest_run_id"])
            .is_some_and(|id| id.to_string() == *key && applied_runs.contains(&id))
        {
            return Err("Quest result does not match the applied Run ledger");
        }
        if !clear_flags.contains_key(&quest_clear_key(&result["quest_id"])?) {
            return Err("Applied Quest reward is missing its clear flag");
        }
    }
    Ok(applied_runs)
}

pub(super) fn pending_reward(state: &Value) -> Result<Value, &'static str> {
    let results = results(state)?;
    let applied_runs = validated_applied_runs(state)?;
    let pending = results
        .iter()
        .filter(|(_, result)| is_unacknowledged(result))
        .min_by_key(|(_, result)| integer(&result["quest_run_id"]).unwrap_or(MAX_SAFE));
    if let Some((key, result)) = pending {
        if result["outcome"] == "defeat" {
            return Err("敗北結果に報酬の受取記録があります。保存データを保持しました。");
        }
        if result["result_finalized"] != true {
            return Err("Quest結果の確定状態が不正です。保存データを保持しました。");
        }
        let id = allocated_reward_run(state, &result["quest_run_id"])
            .filter(|id| id.to_string() == *key)
            .ok_or("Invalid pending Quest Run identity")?;
        validate_history_reward(result)?;
        let received = result["reward_applied"] == true;
        if applied_runs.contains(&id) != received {
            return Err("Quest result does not match the applied Run ledger");
        }
        if received && !quest_cleared(state, &result["quest_id"])? {
            return Err("Applied Quest reward is missing its clear flag");
        }
        if received {
            return Ok(json!({"kind":"reward","result":applied_reward_display(result.clone())}));
        }
        return Ok(json!({"kind":"reward","result":result}));
    }
    Ok(Value::Null)
}
