use crate::serialization::value::positive_safe_u64;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const INVALID: &str = "進行状態の保存データが不正です。";

pub(crate) fn has_progress_fields(economy: &Value) -> bool {
    [
        "progress_initialized",
        "ownership_mode",
        "leader",
        "quest_helper",
        "story_unlock_all",
        "story_part_unlocks",
        "first_reward_eligibility_lost",
    ]
    .iter()
    .any(|key| economy.get(key).is_some())
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnershipMode {
    Standard,
    UrSsrComplete,
    FullComplete,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedCharacterReference {
    pub owned_instance_id: u64,
    pub character_id: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StoryPartUnlocks {
    pub hortensia1: bool,
    pub hortensia2: bool,
    pub hortensia3: bool,
    pub zero: bool,
    pub reloaded: bool,
}

impl StoryPartUnlocks {
    pub const fn initial(initialized: bool) -> Self {
        Self {
            hortensia1: initialized,
            hortensia2: false,
            hortensia3: false,
            zero: false,
            reloaded: false,
        }
    }

    fn valid(self, initialized: bool) -> bool {
        self.hortensia1 == initialized
            && (!self.hortensia2 || self.hortensia1)
            && (!self.hortensia3 || self.hortensia2)
            && (!self.zero || self.hortensia3)
            && (!self.reloaded || self.zero)
    }

    pub fn loading_sprite(self) -> Option<LoadingSprite> {
        if self.zero || self.reloaded {
            Some(LoadingSprite::ZeroReloaded)
        } else if self.hortensia3 {
            Some(LoadingSprite::Hortensia3)
        } else if self.hortensia2 {
            Some(LoadingSprite::Hortensia2)
        } else if self.hortensia1 {
            Some(LoadingSprite::Hortensia1)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LoadingSprite {
    Hortensia1,
    Hortensia2,
    Hortensia3,
    ZeroReloaded,
}

impl LoadingSprite {
    pub fn filename(self) -> &'static str {
        match self {
            Self::Hortensia1 => "loading_qooMarius.png",
            Self::Hortensia2 => "loading_marius.png",
            Self::Hortensia3 => "loading_fatefulbell.png",
            Self::ZeroReloaded => "loading_Bernadette.png",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct ProgressStatus {
    pub ownership_mode: Option<OwnershipMode>,
    pub leader: Option<OwnedCharacterReference>,
    pub quest_helper: Option<OwnedCharacterReference>,
    pub story_unlock_all: bool,
    pub story_part_unlocks: StoryPartUnlocks,
    pub loading_sprite_selection: Option<LoadingSprite>,
    pub first_reward_eligibility_lost: bool,
}

impl ProgressStatus {
    pub fn from_economy(economy: &Value) -> Result<Self, &'static str> {
        super::storage::kuu_access_times(economy)?;
        let initialized = economy["progress_initialized"].as_bool().ok_or(INVALID)?;
        let story_part_unlocks =
            StoryPartUnlocks::deserialize(economy.get("story_part_unlocks").ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
        let loading_sprite_selection =
            Option::<LoadingSprite>::deserialize(&economy["loading_sprite_selection"])
                .map_err(|_| INVALID)?;
        let story_unlock_all = economy["story_unlock_all"].as_bool().ok_or(INVALID)?;
        let first_reward_eligibility_lost = economy["first_reward_eligibility_lost"]
            .as_bool()
            .ok_or(INVALID)?;
        let ownership_mode =
            Option::<OwnershipMode>::deserialize(economy.get("ownership_mode").ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
        let leader =
            Option::<OwnedCharacterReference>::deserialize(economy.get("leader").ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
        let quest_helper = Option::<OwnedCharacterReference>::deserialize(
            economy.get("quest_helper").ok_or(INVALID)?,
        )
        .map_err(|_| INVALID)?;
        if initialized != ownership_mode.is_some()
            || initialized != leader.is_some()
            || initialized != quest_helper.is_some()
            || !story_part_unlocks.valid(initialized)
            || story_unlock_all && (!initialized || !first_reward_eligibility_lost)
        {
            return Err(INVALID);
        }
        if let Some(leader) = leader {
            let inventory = super::storage::owned_inventory(economy)?
                .as_array()
                .ok_or(INVALID)?;
            let required = super::party_storage::INITIAL_MEMBER_COUNT;
            let owned_count = inventory
                .iter()
                .filter(|slot| positive_safe_u64(&slot["owned_instance_id"]).is_some())
                .take(required)
                .count();
            if owned_count < required
                || !owns_reference(inventory, leader)
                || !owns_reference(inventory, quest_helper.ok_or(INVALID)?)
            {
                return Err(INVALID);
            }
        }
        Ok(Self {
            ownership_mode,
            leader,
            quest_helper,
            story_unlock_all,
            story_part_unlocks,
            loading_sprite_selection,
            first_reward_eligibility_lost,
        })
    }
}

fn owns_reference(inventory: &[Value], unit: OwnedCharacterReference) -> bool {
    unit.character_id != 0
        && inventory.iter().any(|slot| {
            positive_safe_u64(&slot["owned_instance_id"]) == Some(unit.owned_instance_id)
                && slot["character_id"].as_u64() == Some(u64::from(unit.character_id))
        })
}

pub(super) fn set_quest_helper(
    economy: &mut Value,
    target: &Value,
    previous: &Value,
    revision: &Value,
) -> Result<Value, &'static str> {
    set_owned_reference(
        economy,
        target,
        previous,
        revision,
        "quest_helper",
        "助っ人または所持状態が変更されています。",
        "助っ人に設定する所持個体を確認できません。",
    )
}

pub(super) fn set_leader(
    economy: &mut Value,
    target: &Value,
    previous: &Value,
    revision: &Value,
) -> Result<Value, &'static str> {
    set_owned_reference(
        economy,
        target,
        previous,
        revision,
        "leader",
        "リーダーまたは所持状態が変更されています。",
        "リーダーに設定する所持個体を確認できません。",
    )
}

fn set_owned_reference(
    economy: &mut Value,
    target: &Value,
    previous: &Value,
    revision: &Value,
    field: &str,
    conflict: &'static str,
    missing: &'static str,
) -> Result<Value, &'static str> {
    ProgressStatus::from_economy(economy)?;
    if economy[field].is_null()
        || &economy[field] != previous
        || &economy["inventory_revision"] != revision
    {
        return Err(conflict);
    }
    if super::storage::pending(economy)?
        || economy.get("initial_party_pending").is_some()
        || [
            "quest_entry_pending",
            "story_viewing_pending",
            "quest_party_edit_pending",
            "story_defeat_decline_pending",
        ]
        .iter()
        .any(|key| !economy[*key].is_null())
    {
        return Err("進行中の操作を完了してください。");
    }
    let target = OwnedCharacterReference::deserialize(target).map_err(|_| INVALID)?;
    let inventory = super::storage::economy_inventory(economy)?
        .as_array()
        .ok_or(INVALID)?;
    if !owns_reference(inventory, target) {
        return Err(missing);
    }
    let selected = serde_json::json!(target);
    economy[field] = selected.clone();
    Ok(selected)
}

/// Shared by fixed Quest clear rewards, including those for story Quests.
pub fn fixed_clear_reward_eligible(economy: &Value, quest_id: u32) -> Result<bool, &'static str> {
    let progress = ProgressStatus::from_economy(economy)?;
    let cleared = super::storage::quest_clear_flags(economy)?;
    if progress.ownership_mode.is_none() {
        return Err("所持モードが未確定です");
    }
    Ok(!progress.first_reward_eligibility_lost
        && !cleared.contains_key(&format!("{quest_id}.json")))
}

/// Prepare the update while holding the economy lock and checking the active Quest Run.
pub fn enable_story_unlock_all(
    economy: &mut Value,
    has_active_quest: bool,
) -> Result<(), &'static str> {
    let progress = ProgressStatus::from_economy(economy)?;
    super::storage::quest_clear_flags(economy)?;
    super::storage::story_read_flags(economy)?;
    if progress.ownership_mode.is_none() {
        return Err("所持モードが未確定です");
    }
    if progress.story_unlock_all {
        return Ok(());
    }
    if has_active_quest
        || !economy["quest_entry_pending"].is_null()
        || !economy[STORY_JOURNAL].is_null()
        || super::storage::pending(economy)?
    {
        return Err("未完了のQuestがあります");
    }
    economy["story_unlock_all"] = Value::Bool(true);
    economy["first_reward_eligibility_lost"] = Value::Bool(true);
    Ok(())
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StoryViewingTarget {
    pub quest_id: u32,
    pub sid: u32,
    pub party_id: u64,
    pub generation: u64,
    pub request_id: String,
    pub selection: serde_json::Map<String, Value>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoryViewingJournal {
    target: StoryViewingTarget,
    completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    candidate_run_id: Option<u64>,
}

impl StoryViewingJournal {
    fn read(economy: &Value) -> Result<Self, &'static str> {
        const CORRUPT: &str = "ストーリー閲覧の復旧記録が破損しています。";
        let journal = Self::deserialize(&economy[STORY_JOURNAL]).map_err(|_| CORRUPT)?;
        if !journal.target.is_valid()
            || journal.candidate_run_id.is_some_and(|run_id| {
                !journal.completed
                    || run_id == 0
                    || positive_safe_u64(&economy["next_run_id"])
                        .is_none_or(|next_run| run_id >= next_run)
            })
        {
            return Err(CORRUPT);
        }
        Ok(journal)
    }
}

const STORY_JOURNAL: &str = "story_viewing_pending";
pub(crate) const QUEST_RETURN_PENDING: &str = "quest_return_pending";

fn require_unresolved_story_run(economy: &Value, run_id: u64) -> Result<(), &'static str> {
    let results = economy["results"]
        .as_object()
        .ok_or("クエスト結果の保存形式が不正です。")?;
    if results.contains_key(&run_id.to_string()) || applied_story_run(economy, run_id)? {
        return Err(
            "出撃候補に対応するクエストの結果または報酬が保存されています。クエストの保存を先に復旧してください。",
        );
    }
    Ok(())
}

fn applied_story_run(economy: &Value, run_id: u64) -> Result<bool, &'static str> {
    let next_run =
        positive_safe_u64(&economy["next_run_id"]).ok_or("Questの採番情報が不正です。")?;
    if run_id == 0 || run_id >= next_run {
        return Err("未採番のQuestRunIDです。");
    }
    let ledger = economy["applied_runs"]
        .as_array()
        .ok_or("クエスト報酬の台帳が不正です。")?;
    let mut applied = std::collections::BTreeSet::new();
    for entry in ledger {
        let id = positive_safe_u64(entry)
            .filter(|&id| id < next_run)
            .ok_or("クエスト報酬の台帳が不正です。")?;
        if !applied.insert(id) {
            return Err("クエスト報酬の台帳に重複したRun IDがあります。");
        }
    }
    Ok(applied.contains(&run_id))
}

fn require_no_pending_story_return(economy: &Value) -> Result<(), &'static str> {
    if economy[QUEST_RETURN_PENDING].is_null() {
        Ok(())
    } else {
        Err("出撃後の復帰記録が残っています。クエストの保存状態を先に確認してください。")
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoryQuestReturn {
    run_id: u64,
    quest_id: u32,
    generation: u64,
    selection: serde_json::Map<String, Value>,
}

impl StoryQuestReturn {
    fn is_valid(&self, next_run: u64) -> bool {
        (1..next_run).contains(&self.run_id)
            && self.generation <= crate::serialization::value::MAX_SAFE_INTEGER
            && super::categories::has_supported_quest_id_format(self.quest_id)
    }
}

/// Keep durable story records usable after deletion invalidates old callers.
pub(crate) fn advance_story_recovery_generation(economy: &mut Value, generation: u64, next: u64) {
    if recoverable_story_viewing(economy, generation).is_ok_and(|journal| journal.is_some()) {
        economy[STORY_JOURNAL]["target"]["generation"] = Value::from(next);
    }
    let Some(next_run) = positive_safe_u64(&economy["next_run_id"]) else {
        return;
    };
    if StoryQuestReturn::deserialize(&economy[QUEST_RETURN_PENDING])
        .is_ok_and(|context| context.generation == generation && context.is_valid(next_run))
    {
        economy[QUEST_RETURN_PENDING]["generation"] = Value::from(next);
    }
    if let Some(results) = economy["results"].as_object_mut() {
        for (key, result) in results {
            if StoryQuestReturn::deserialize(&result["return_context"]).is_ok_and(|context| {
                context.generation == generation
                    && context.is_valid(next_run)
                    && *key == context.run_id.to_string()
                    && result["quest_run_id"] == context.run_id
                    && result["quest_id"] == context.quest_id
            }) {
                result["return_context"]["generation"] = Value::from(next);
            }
        }
    }
}

/// Apply only to the state produced by a successful Continue commit.
pub fn carry_story_quest_return_on_continue(economy: &mut Value) {
    let Ok(context) = StoryQuestReturn::deserialize(&economy[QUEST_RETURN_PENDING]) else {
        return;
    };
    if !positive_safe_u64(&economy["next_run_id"])
        .is_some_and(|next_run| context.is_valid(next_run))
    {
        return;
    }
    let entry = &economy["quest_entry_pending"];
    let Some(new_run_id) = positive_safe_u64(&entry["new_run_id"]) else {
        return;
    };
    if entry["old_run_id"] == context.run_id
        && entry["quest_id"] == context.quest_id
        && new_run_id > context.run_id
    {
        economy[QUEST_RETURN_PENDING]["run_id"] = serde_json::json!(new_run_id);
    }
}

pub(crate) fn take_story_quest_return(
    economy: &mut Value,
    run_id: u64,
    quest: &Value,
) -> Option<Value> {
    let return_context = story_quest_return(economy, run_id, quest)?;
    economy[QUEST_RETURN_PENDING] = Value::Null;
    Some(return_context)
}

pub fn story_quest_return(economy: &Value, run_id: u64, quest: &Value) -> Option<Value> {
    let saved = &economy[QUEST_RETURN_PENDING];
    let context = StoryQuestReturn::deserialize(saved).ok()?;
    let next_run = positive_safe_u64(&economy["next_run_id"])?;
    (context.is_valid(next_run) && context.run_id == run_id && *quest == context.quest_id)
        .then(|| saved.clone())
}

fn story_viewing_candidate(economy: &Value, generation: u64) -> Option<(u64, u32)> {
    let journal = StoryViewingJournal::read(economy).ok()?;
    let run_id = journal.candidate_run_id?;
    (journal.target.generation == generation
        && super::storage::story_read_flags(economy)
            .is_ok_and(|flags| flags.contains_key(&journal.target.sid.to_string())))
    .then_some((run_id, journal.target.quest_id))
}

fn acknowledged_story_viewing_run(economy: &Value, generation: u64) -> Option<u64> {
    let (run_id, quest_id) = story_viewing_candidate(economy, generation)?;
    let result = &economy["results"][run_id.to_string()];
    acknowledged_quest_result(economy, result, run_id, quest_id).then_some(run_id)
}

fn acknowledged_quest_result(economy: &Value, result: &Value, run_id: u64, quest_id: u32) -> bool {
    result["quest_id"] == quest_id
        && result["reward_receipt_acknowledged"] == true
        && super::storage::apply(
            economy.clone(),
            "readAppliedReward",
            &serde_json::json!([run_id, true]),
        )
        .is_ok()
}

fn acknowledged_pending_story_return(economy: &Value, generation: u64) -> Option<u64> {
    let context = StoryQuestReturn::deserialize(&economy[QUEST_RETURN_PENDING]).ok()?;
    let next_run = positive_safe_u64(&economy["next_run_id"])?;
    let result = &economy["results"][context.run_id.to_string()];
    (context.generation == generation
        && context.is_valid(next_run)
        && acknowledged_quest_result(economy, result, context.run_id, context.quest_id))
    .then_some(context.run_id)
}

pub(crate) const STORY_DEFEAT_DECLINE: &str = "story_defeat_decline_pending";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoryDefeatDecline {
    run_id: u64,
    quest_id: u32,
    generation: u64,
    sha256: String,
}

pub(crate) fn prepare_story_defeat_decline(
    economy: &mut Value,
    value: &Value,
) -> Result<(), String> {
    const INVALID: &str = "敗北したクエストの撤退記録を確認できません。";
    let decline = StoryDefeatDecline::deserialize(value).map_err(|_| INVALID)?;
    if !economy[STORY_DEFEAT_DECLINE].is_null()
        || economy["results"][decline.run_id.to_string()]["outcome"] != "defeat"
        || !crate::assets::browser_policy::hash(&value["sha256"])
    {
        return Err(INVALID.into());
    }
    if finish_story_quest_return(
        &mut economy.clone(),
        decline.generation,
        decline.run_id,
        decline.quest_id,
    ) {
        economy[STORY_DEFEAT_DECLINE] = value.clone();
    }
    Ok(())
}

pub(crate) fn finish_story_defeat_decline(
    economy: &mut Value,
    generation: u64,
) -> Result<(), String> {
    const INVALID: &str = "敗北したクエストの撤退記録を確認できません。";
    let decline =
        StoryDefeatDecline::deserialize(&economy[STORY_DEFEAT_DECLINE]).map_err(|_| INVALID)?;
    if decline.generation != generation
        || economy["results"][decline.run_id.to_string()]["outcome"] != "defeat"
        || !crate::assets::browser_policy::hash(&economy[STORY_DEFEAT_DECLINE]["sha256"])
        || !finish_story_quest_return(economy, generation, decline.run_id, decline.quest_id)
    {
        return Err(INVALID.into());
    }
    economy[STORY_DEFEAT_DECLINE] = Value::Null;
    Ok(())
}

pub fn clear_acknowledged_story_recovery(economy: &mut Value, generation: u64) -> bool {
    if !economy["quest_entry_pending"].is_null() {
        return false;
    }
    let mut changed = acknowledged_story_viewing_run(economy, generation).is_some();
    if changed {
        economy[STORY_JOURNAL] = Value::Null;
    }
    if acknowledged_pending_story_return(economy, generation).is_some() {
        economy[QUEST_RETURN_PENDING] = Value::Null;
        changed = true;
    }
    let Some(results) = economy["results"].as_object() else {
        return false;
    };
    let Some(next_run) = positive_safe_u64(&economy["next_run_id"]) else {
        return changed;
    };
    let acknowledged_keys: Vec<_> = results
        .iter()
        .filter_map(|(key, result)| {
            let context = StoryQuestReturn::deserialize(&result["return_context"]).ok()?;
            (context.generation == generation
                && context.is_valid(next_run)
                && *key == context.run_id.to_string()
                && acknowledged_quest_result(economy, result, context.run_id, context.quest_id))
            .then(|| key.clone())
        })
        .collect();
    for key in acknowledged_keys {
        if let Some(fields) = economy["results"][&key].as_object_mut() {
            changed |= fields.remove("return_context").is_some();
        }
    }
    changed
}

/// Call after explicit result confirmation or defeat dismissal and checkpoint removal.
pub fn finish_story_quest_return(
    economy: &mut Value,
    generation: u64,
    run_id: u64,
    quest_id: u32,
) -> bool {
    let key = run_id.to_string();
    let result = &economy["results"][&key];
    if !economy["quest_entry_pending"].is_null()
        || result["quest_run_id"] != run_id
        || result["quest_id"] != quest_id
        || result["result_finalized"] != true
    {
        return false;
    }
    if result["outcome"] == "defeat" {
        if result["reward_applied"] == true
            || result["reward_receipt_acknowledged"] == true
            || applied_story_run(economy, run_id) != Ok(false)
        {
            return false;
        }
        let remove_pending = story_quest_return(economy, run_id, &Value::from(quest_id))
            .is_some_and(|context| context["generation"] == generation);
        let remove_journal =
            story_viewing_candidate(economy, generation) == Some((run_id, quest_id));
        if remove_pending {
            economy[QUEST_RETURN_PENDING] = Value::Null;
        }
        if remove_journal {
            economy[STORY_JOURNAL] = Value::Null;
        }
        return remove_pending || remove_journal;
    }
    if !acknowledged_quest_result(economy, result, run_id, quest_id) {
        return false;
    }
    let remove_context =
        StoryQuestReturn::deserialize(&result["return_context"]).is_ok_and(|context| {
            context.run_id == run_id
                && context.quest_id == quest_id
                && context.generation == generation
                && positive_safe_u64(&economy["next_run_id"])
                    .is_some_and(|next_run| context.is_valid(next_run))
        });
    let remove_journal = acknowledged_story_viewing_run(economy, generation) == Some(run_id);
    let remove_pending = story_quest_return(economy, run_id, &Value::from(quest_id))
        .is_some_and(|context| context["generation"] == generation);
    if remove_context && let Some(result) = economy["results"][&key].as_object_mut() {
        result.remove("return_context");
    }
    if remove_journal {
        economy[STORY_JOURNAL] = Value::Null;
    }
    if remove_pending {
        economy[QUEST_RETURN_PENDING] = Value::Null;
    }
    remove_context || remove_journal || remove_pending
}

pub(crate) fn clear_story_recovery_for_history(
    economy: &mut Value,
    generation: u64,
) -> Result<(), &'static str> {
    const UNRESOLVED: &str = "敗北履歴と帰還記録が一致しません。保存データは保持されています。";
    if let Ok(context) = StoryQuestReturn::deserialize(&economy[QUEST_RETURN_PENDING])
        && economy["results"][context.run_id.to_string()]["outcome"] == "defeat"
    {
        finish_story_quest_return(economy, generation, context.run_id, context.quest_id);
        if !economy[QUEST_RETURN_PENDING].is_null() {
            return Err(UNRESOLVED);
        }
    }
    if let Ok(journal) = StoryViewingJournal::read(economy)
        && let Some(run_id) = journal.candidate_run_id
        && economy["results"][run_id.to_string()]["outcome"] == "defeat"
        && !finish_story_quest_return(economy, generation, run_id, journal.target.quest_id)
    {
        return Err(UNRESOLVED);
    }
    if acknowledged_story_viewing_run(economy, generation).is_some() {
        economy[STORY_JOURNAL] = Value::Null;
    }
    if acknowledged_pending_story_return(economy, generation).is_some() {
        economy[QUEST_RETURN_PENDING] = Value::Null;
    }
    Ok(())
}

/// Resolve any previous viewing or return record before admitting another Quest.
pub fn check_story_quest_admission(economy: &Value, quest_id: &Value) -> Result<(), &'static str> {
    require_no_pending_story_return(economy)?;
    if economy[STORY_JOURNAL].is_null() {
        return Ok(());
    }
    let journal = StoryViewingJournal::read(economy)?;
    let target = &journal.target;
    if !super::storage::story_read_flags(economy)?.contains_key(&target.sid.to_string()) {
        return Err("ストーリー閲覧の復旧記録が破損しています。");
    }
    if let Some(run_id) = journal.candidate_run_id {
        require_unresolved_story_run(economy, run_id)?;
    }
    if !journal.completed || *quest_id != target.quest_id {
        return Err("未解決のストーリー閲覧を復旧してください。");
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn check_story_sortie_selection(
    economy: &Value,
    quest_id: &Value,
    party_id: &Value,
    generation: &Value,
    viewing_request: &Value,
) -> Result<Option<&'static str>, &'static str> {
    if economy[STORY_JOURNAL].is_null() {
        if !viewing_request.is_null() {
            return Ok(Some("QUEST_STORY_VIEWING_RECOVERY_REQUIRED"));
        }
        if let Some(id) = quest_id.as_u64().and_then(|id| u32::try_from(id).ok())
            && super::categories::StoryPart::has_quest_id_format(id)
            && !super::storage::story_read_flags(economy)?.contains_key(&id.to_string())
        {
            return Ok(Some("QUEST_STORY_VIEWING_REQUIRED"));
        }
        return Ok(None);
    }
    let journal = StoryViewingJournal::read(economy)?;
    if generation.as_u64() != Some(journal.target.generation) {
        return Err("現在の保存とストーリー閲覧の復旧記録が一致しません。");
    }
    if party_id.as_u64() != Some(journal.target.party_id) {
        return Err("ストーリー閲覧に対応する保存パーティを確認してください。");
    }
    if viewing_request.as_str() != Some(journal.target.request_id.as_str()) {
        return Ok(Some("QUEST_STORY_VIEWING_RECOVERY_REQUIRED"));
    }
    Ok(None)
}

/// Read after the caller has ruled out a recoverable Quest snapshot.
pub fn story_viewing_recovery(economy: &Value, generation: u64) -> Result<Value, String> {
    serde_json::to_value(recoverable_story_viewing(economy, generation)?)
        .map_err(|error| error.to_string())
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn inspect_story_viewing_recovery(
    economy: &Value,
    generation: u64,
) -> Result<Value, String> {
    if economy.is_null() {
        return Ok(serde_json::json!({"kind":"none"}));
    }
    if !economy["quest_entry_pending"].is_null() || super::storage::pending(economy)? {
        return Ok(serde_json::json!({"kind":"quest"}));
    }
    require_no_pending_story_return(economy)?;
    Ok(match recoverable_story_viewing(economy, generation)? {
        Some(journal) => serde_json::json!({"kind":"story", "completed":journal.completed,
            "party_id":journal.target.party_id, "quest_id":journal.target.quest_id}),
        None => serde_json::json!({"kind":"none"}),
    })
}

fn recoverable_story_viewing(
    economy: &Value,
    generation: u64,
) -> Result<Option<StoryViewingJournal>, &'static str> {
    if economy[STORY_JOURNAL].is_null()
        || super::storage::pending(economy)?
        || !economy["quest_entry_pending"].is_null()
    {
        return Ok(None);
    }
    let progress = ProgressStatus::from_economy(economy)?;
    let journal = StoryViewingJournal::read(economy)?;
    let target = &journal.target;
    let flags = super::storage::story_read_flags(economy)?;
    if progress.ownership_mode.is_none()
        || target.generation != generation
        || !flags.contains_key(&target.sid.to_string())
    {
        return Err("現在の保存とストーリー閲覧の復旧記録が一致しません。");
    }
    require_no_pending_story_return(economy)?;
    if let Some(run_id) = journal.candidate_run_id {
        require_unresolved_story_run(economy, run_id)?;
    }
    Ok(Some(journal))
}

/// Replace the expired request after the caller has revalidated admission and storage.
pub fn renew_story_viewing_request(
    economy: &mut Value,
    previous_request: &str,
    target: StoryViewingTarget,
) -> Result<bool, String> {
    renew_story_viewing_request_for_phase(economy, previous_request, target, None)
}

pub fn renew_story_viewing_request_for_phase(
    economy: &mut Value,
    previous_request: &str,
    target: StoryViewingTarget,
    expected_completed: Option<bool>,
) -> Result<bool, String> {
    let mut journal = recoverable_story_viewing(economy, target.generation)?
        .ok_or("再開できるストーリー閲覧の復旧記録がありません。")?;
    if !target.is_valid()
        || journal.target.request_id != previous_request
        || target.request_id == previous_request
        || target.sid != journal.target.sid
        || expected_completed.is_some_and(|completed| completed != journal.completed)
        || (!journal.completed
            && (target.party_id != journal.target.party_id
                || target.selection != journal.target.selection))
    {
        return Err("ストーリー閲覧の再開要求と復旧記録が一致しません。".into());
    }
    journal.target = target;
    journal.candidate_run_id = None;
    economy[STORY_JOURNAL] = serde_json::to_value(&journal).map_err(|error| error.to_string())?;
    Ok(journal.completed)
}

impl StoryViewingTarget {
    fn is_valid(&self) -> bool {
        use crate::serialization::value::MAX_SAFE_INTEGER;
        self.sid == self.quest_id
            && super::categories::StoryPart::has_quest_id_format(self.quest_id)
            && (1..=u64::from(super::party_storage::SAVED_PARTY_COUNT)).contains(&self.party_id)
            && self.generation <= MAX_SAFE_INTEGER
            && !self.request_id.is_empty()
    }
}

/// Starts a verified viewing request before the isolated page receives control.
pub fn begin_story_viewing(economy: &mut Value, target: StoryViewingTarget) -> Result<(), String> {
    let progress = ProgressStatus::from_economy(economy)?;
    let read_flags = super::storage::story_read_flags(economy)?;
    require_no_pending_story_return(economy)?;
    if progress.ownership_mode.is_none()
        || super::storage::pending(economy)?
        || !economy["quest_entry_pending"].is_null()
    {
        return Err("ストーリー閲覧を開始できません。".into());
    }
    if !target.is_valid() || !economy[STORY_JOURNAL].is_null() {
        return Err("ストーリー閲覧の復旧記録が不正か、既に存在します。".into());
    }
    let sid = target.sid.to_string();
    if read_flags.contains_key(&sid) {
        return Err("既読のストーリーは閲覧せず出撃準備へ進んでください。".into());
    }
    economy[STORY_JOURNAL] = serde_json::to_value(StoryViewingJournal {
        target,
        completed: false,
        candidate_run_id: None,
    })
    .map_err(|error| error.to_string())?;
    economy["story_read_flags"][sid] = Value::Bool(true);
    Ok(())
}

/// Associate an allocated Run before attempting to persist its start.
pub fn bind_story_viewing_run(
    economy: &mut Value,
    target: &StoryViewingTarget,
    run_id: u64,
) -> Result<(), String> {
    let journal = recoverable_story_viewing(economy, target.generation)?
        .ok_or("出撃に対応するストーリー閲覧記録がありません。")?;
    let next_run =
        positive_safe_u64(&economy["next_run_id"]).ok_or("Questの採番情報が不正です。")?;
    if !journal.completed
        || journal.target != *target
        || run_id == 0
        || run_id >= next_run
        || journal
            .candidate_run_id
            .is_some_and(|previous| run_id < previous)
    {
        return Err("ストーリー閲覧と出撃候補が一致しません。".into());
    }
    require_unresolved_story_run(economy, run_id)?;
    checked_story_return_context(economy, target, run_id)?;
    economy[STORY_JOURNAL]["candidate_run_id"] = serde_json::json!(run_id);
    Ok(())
}

pub fn bind_story_viewing_checkpoint(
    economy: &mut Value,
    generation: u64,
    party_id: u64,
    snapshot: &Value,
) -> Result<bool, String> {
    if economy[STORY_JOURNAL].is_null() {
        return Ok(false);
    }
    let journal = StoryViewingJournal::read(economy)?;
    let target = &journal.target;
    if target.generation != generation
        || target.party_id != party_id
        || snapshot["quest_id"] != target.quest_id
    {
        return Err("出撃候補とストーリー閲覧の復旧記録が一致しません。".into());
    }
    let run_id = positive_safe_u64(&snapshot["quest_run_id"]).ok_or("QuestRunIDが不正です。")?;
    bind_story_viewing_run(economy, target, run_id)?;
    Ok(journal.candidate_run_id != Some(run_id))
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn finalize_committed_quest_party(
    economy: Value,
    generation: u64,
    party_id: u32,
    snapshot: &str,
) -> Result<Value, String> {
    if !(1..=super::party_storage::SAVED_PARTY_COUNT).contains(&party_id) {
        return Err("Invalid committed Quest party ID".into());
    }
    let mut verified = super::storage::apply(economy, "recovery", &serde_json::json!([snapshot]))?;
    let mut economy = verified["state"].take();
    let snapshot = crate::serialization::json::parse_value(snapshot)?;
    clear_story_viewing_after_start_for_party(
        &mut economy,
        generation,
        Some(u64::from(party_id)),
        &snapshot,
    )?;
    economy["last_quest_party_id"] = serde_json::json!(party_id);
    Ok(economy)
}

/// Consume the journal only after reading back the durable start for this Run.
pub fn clear_story_viewing_after_start(
    economy: &mut Value,
    generation: u64,
    snapshot: &Value,
) -> Result<bool, String> {
    clear_story_viewing_after_start_for_party(economy, generation, None, snapshot)
}

pub fn clear_story_viewing_after_start_for_party(
    economy: &mut Value,
    generation: u64,
    party_id: Option<u64>,
    snapshot: &Value,
) -> Result<bool, String> {
    if economy[STORY_JOURNAL].is_null() {
        return Ok(false);
    }
    let journal = StoryViewingJournal::read(economy)?;
    if !journal.completed
        || journal.target.generation != generation
        || !super::storage::story_read_flags(economy)?.contains_key(&journal.target.sid.to_string())
        || party_id.is_some_and(|id| id != journal.target.party_id)
        || snapshot["quest_id"] != journal.target.quest_id
        || positive_safe_u64(&snapshot["quest_run_id"]) != journal.candidate_run_id
        || journal.candidate_run_id.is_none()
    {
        return Err("保存済みのQuest開始とストーリー閲覧が一致しません。".into());
    }
    let run_id = journal.candidate_run_id.ok_or("QuestRunIDが不正です。")?;
    economy[QUEST_RETURN_PENDING] = checked_story_return_context(economy, &journal.target, run_id)?;
    economy[STORY_JOURNAL] = Value::Null;
    Ok(true)
}

fn checked_story_return_context(
    economy: &Value,
    target: &StoryViewingTarget,
    run_id: u64,
) -> Result<Value, String> {
    let return_context = serde_json::to_value(StoryQuestReturn {
        run_id,
        quest_id: target.quest_id,
        generation: target.generation,
        selection: target.selection.clone(),
    })
    .map_err(|error| error.to_string())?;
    let existing = &economy[QUEST_RETURN_PENDING];
    if !existing.is_null() && *existing != return_context {
        return Err("保存済みの帰還記録とストーリー閲覧が一致しません。".into());
    }
    Ok(return_context)
}

/// Records a completion already authenticated by the viewing controller.
pub fn complete_story_viewing(
    economy: &mut Value,
    target: &StoryViewingTarget,
) -> Result<(), String> {
    let journal = recoverable_story_viewing(economy, target.generation)?
        .ok_or("完了できるストーリー閲覧の復旧記録がありません。")?;
    if journal.completed || journal.target != *target {
        return Err("現在のストーリー閲覧と完了通知が一致しません。".into());
    }
    economy[STORY_JOURNAL]["completed"] = Value::Bool(true);
    Ok(())
}

/// Cancel only after the caller has safely stopped preparation and checked for a durable Snapshot.
pub fn cancel_completed_story_viewing(
    economy: &mut Value,
    target: &StoryViewingTarget,
    has_durable_snapshot: bool,
) -> Result<(), String> {
    if has_durable_snapshot {
        return Err("確定済みのQuest開始を復旧してください。".into());
    }
    let journal = recoverable_story_viewing(economy, target.generation)?
        .ok_or("取消可能なストーリー閲覧の復旧記録がありません。")?;
    if !journal.completed || journal.target != *target {
        return Err("現在のストーリー閲覧と取消要求が一致しません。".into());
    }
    economy[STORY_JOURNAL] = Value::Null;
    Ok(())
}
