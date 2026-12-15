use crate::serialization::value::positive_safe_u64;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const INVALID: &str = "進行状態の保存データが不正です。";

pub(crate) fn has_progress_fields(economy: &Value) -> bool {
    [
        "progress_initialized",
        "ownership_mode",
        "leader",
        "story_unlock_all",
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

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Leader {
    pub owned_instance_id: u64,
    pub character_id: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ProgressStatus {
    pub ownership_mode: Option<OwnershipMode>,
    pub leader: Option<Leader>,
    pub story_unlock_all: bool,
    pub first_reward_eligibility_lost: bool,
}

impl ProgressStatus {
    pub fn from_economy(economy: &Value) -> Result<Self, &'static str> {
        let initialized = economy["progress_initialized"].as_bool().ok_or(INVALID)?;
        let story_unlock_all = economy["story_unlock_all"].as_bool().ok_or(INVALID)?;
        let first_reward_eligibility_lost = economy["first_reward_eligibility_lost"]
            .as_bool()
            .ok_or(INVALID)?;
        let ownership_mode =
            Option::<OwnershipMode>::deserialize(economy.get("ownership_mode").ok_or(INVALID)?)
                .map_err(|_| INVALID)?;
        let leader = Option::<Leader>::deserialize(economy.get("leader").ok_or(INVALID)?)
            .map_err(|_| INVALID)?;
        if initialized != ownership_mode.is_some()
            || initialized != leader.is_some()
            || story_unlock_all && (!initialized || !first_reward_eligibility_lost)
        {
            return Err(INVALID);
        }
        if let Some(leader) = leader {
            let inventory = super::storage::owned_inventory(economy)?
                .as_array()
                .ok_or(INVALID)?;
            if leader.character_id == 0
                || !inventory.iter().any(|slot| {
                    positive_safe_u64(&slot["owned_instance_id"]) == Some(leader.owned_instance_id)
                        && slot["character_id"].as_u64() == Some(u64::from(leader.character_id))
                })
            {
                return Err(INVALID);
            }
        }
        Ok(Self {
            ownership_mode,
            leader,
            story_unlock_all,
            first_reward_eligibility_lost,
        })
    }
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
    if progress.ownership_mode.is_none() {
        return Err("所持モードが未確定です");
    }
    if progress.story_unlock_all {
        return Ok(());
    }
    if has_active_quest || super::storage::pending(economy)? {
        return Err("未完了のQuestがあります");
    }
    economy["story_unlock_all"] = Value::Bool(true);
    economy["first_reward_eligibility_lost"] = Value::Bool(true);
    Ok(())
}
