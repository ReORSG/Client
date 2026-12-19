use super::Catalog;
use crate::assets::game_assets::Sources;
use serde_json::{Value, json};

fn story_quest_unlock(
    flags: &serde_json::Map<String, Value>,
    quest_id: u32,
    verified_episode: impl Fn(u32) -> bool,
) -> Option<bool> {
    use crate::quest::categories::StoryPart;
    if !StoryPart::has_quest_id_format(quest_id) || !verified_episode(quest_id) {
        return None;
    }
    let cleared = |id| flags.contains_key(&format!("{id}.json"));
    if cleared(quest_id) {
        return Some(true);
    }
    StoryPart::known_main_story_predecessor(quest_id, verified_episode).map(cleared)
}

fn quest_definition_verified(
    sources: &Sources,
    failures: &std::collections::BTreeMap<&str, &Value>,
    id: u32,
) -> bool {
    sources.quest_waves.contains_key(&id)
        && sources
            .quest_paths
            .get(&id)
            .is_some_and(|path| !failures.contains_key(path.as_str()))
}

mod battle;
mod inputs;
mod party;
mod presentation;

pub(super) fn invalid_quest_input<'a>(
    blockers: impl Iterator<Item = &'a String>,
) -> Option<&'a String> {
    blockers
        .filter(|reason| {
            reason.starts_with("invalid_quest_definition:")
                || reason.starts_with("unresolved_enemy_skill:")
        })
        .min_by_key(|reason| !reason.starts_with("invalid_quest_definition:"))
}

impl Catalog {
    fn verified_quest_sources(&self) -> Result<&Sources, &'static str> {
        self.candidate
            .as_ref()
            .ok_or("Verified Quest inputs are unavailable")
    }

    pub fn require_quest_route(&self, quest_id: u32) -> Result<(), &'static str> {
        let routes = self
            .candidate
            .as_ref()
            .and_then(|candidate| candidate.quest_routes.as_ref())
            .ok_or("Quest遷移辞書を確認できません。")?;
        if routes.values().any(|&id| id == quest_id) {
            Ok(())
        } else {
            Err("復旧対象のQuestが現在の遷移辞書に登録されていません。")
        }
    }

    pub fn quest_ready(&self, id: &Value) -> Value {
        let Some(candidate) = &self.candidate else {
            return self.status();
        };
        let Some(id) = id
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| candidate.quest_paths.contains_key(id))
        else {
            return json!({"ok":false,"kind":"missing","error":"指定されたQuestデータがありません。"});
        };
        let path = &candidate.quest_paths[&id];
        Self::quest_file_failure(path, |path| {
            self.status["failures"]
                .as_array()?
                .iter()
                .find(|failure| failure["path"] == path)
        })
        .cloned()
        .unwrap_or_else(|| Self::known_quest_readiness(candidate, id))
    }

    fn quest_file_failure<'a>(
        path: &str,
        lookup: impl Fn(&str) -> Option<&'a Value>,
    ) -> Option<&'a Value> {
        lookup(path)
    }

    fn known_quest_readiness(candidate: &Sources, id: u32) -> Value {
        let blockers: std::collections::BTreeSet<_> = candidate
            .blockers
            .iter()
            .chain(candidate.quest_blockers.get(&id).into_iter().flatten())
            .collect();
        if blockers.is_empty() {
            return json!({"ok":true});
        }
        if blockers.iter().any(|reason| reason.starts_with("missing_")) {
            return json!({"ok":false,"kind":"missing","code":"QUEST_DATA_MISSING","blockers":blockers,
                "error":"クエストの開始に必要な配布データがそろっていません。"});
        }
        if blockers
            .iter()
            .any(|reason| reason.starts_with("unavailable_"))
        {
            return json!({"ok":false,"kind":"unavailable","code":"QUEST_DATA_UNAVAILABLE","blockers":blockers,
                "error":"クエストの配布データを確認できませんでした。"});
        }
        if let Some(diagnostic) = invalid_quest_input(blockers.iter().copied()) {
            let mut failure = json!({"ok":false,"kind":"invalid_published_data","code":"QUEST_PUBLISHED_DATA_INVALID",
                "diagnostic":diagnostic,"blockers":blockers,
                "error":"配布元のクエストデータに不正があります。配布元の修正が必要です。"});
            if diagnostic.starts_with("invalid_quest_definition:") {
                failure["path"] = json!(candidate.quest_paths[&id]);
            }
            return failure;
        }
        if let Some(diagnostic) = blockers
            .iter()
            .find(|reason| reason.starts_with("blocked_spec:"))
        {
            let mut error = blocked_skill_readiness(diagnostic);
            error["blockers"] = json!(blockers);
            return error;
        }
        json!({"ok":false,"kind":"unsupported","blockers":blockers,
            "error":"このQuestの開始に必要なデータが不足しているか、参照が一致していません。"})
    }
    pub fn quest_entries(&self) -> Value {
        let Some(candidate) = &self.candidate else {
            return json!([]);
        };
        let failures = self.quest_file_failures();
        Value::Array(
            candidate
                .quest_paths
                .iter()
                .map(|(&id, path)| {
                    let failure =
                        Self::quest_file_failure(path, |path| failures.get(path).copied());
                    let readiness = failure
                        .cloned()
                        .unwrap_or_else(|| Self::known_quest_readiness(candidate, id));
                    let wave_count = candidate
                        .quest_waves
                        .get(&id)
                        .filter(|_| !failures.contains_key(path.as_str()))
                        .map(Vec::len);
                    json!({"quest_id":id,"wave_count":wave_count,"readiness":readiness})
                })
                .collect(),
        )
    }

    fn quest_file_failures(&self) -> std::collections::BTreeMap<&str, &Value> {
        self.status["failures"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|failure| Some((failure["path"].as_str()?, failure)))
            .collect()
    }

    pub fn quest_route_progress(&self, economy: &Value, weekday: u8) -> Result<Value, String> {
        use crate::quest::categories::{NormalQuestKind, NormalQuestNumber};
        use crate::quest::{progress::ProgressStatus, storage::quest_clear_flags};

        if weekday > NormalQuestNumber::LAST_WEEKDAY_INDEX {
            return Err("Invalid Quest weekday".into());
        }
        let progress = ProgressStatus::from_economy(economy)?;
        if progress.ownership_mode.is_none() {
            return Err("所持モードが未確定です".into());
        }
        let flags = quest_clear_flags(economy)?;
        let sources = self.verified_quest_sources()?;
        let routes = sources
            .quest_routes
            .as_ref()
            .ok_or("Quest遷移辞書を確認できません。")?;
        let failures = self.quest_file_failures();
        let verified_episode = |id| quest_definition_verified(sources, &failures, id);
        let entries: serde_json::Map<_, _> = routes
            .iter()
            .map(|(key, &quest_id)| {
                let id = quest_id.to_string();
                let cleared = flags.contains_key(&format!("{id}.json"));
                let received_icon = cleared || progress.first_reward_eligibility_lost;
                let definition_verified = verified_episode(quest_id);
                let rewards = if definition_verified { sources.rewards.get(&id) } else { None };
                let first_rewards_available = !received_icon && rewards.is_some_and(|rows| !rows.is_empty());
                let story_quest_unlocked = story_quest_unlock(flags, quest_id, verified_episode);
                let number = NormalQuestNumber::from_id(quest_id);
                let weekday_available = number
                    .filter(|number| number.kind == NormalQuestKind::Daily)
                    .map(|number| number.group == weekday);
                let stage_unlocked = number
                    .filter(|number| matches!(number.kind, NormalQuestKind::Challenge | NormalQuestKind::GrandEscalier))
                    .map(|number| number.prior_attribute_stage().is_none_or(|previous| {
                        previous.quest_id().is_some_and(|id| flags.contains_key(&format!("{id}.json")))
                    }));
                let grand_key_required = number
                    .filter(|number| number.kind == NormalQuestKind::GrandEscalier)
                    .and_then(|number| u8::try_from(number.number).ok())
                    .and_then(crate::quest::categories::grand_key_cost);
                (
                    key.clone(),
                    json!({"quest_id":quest_id,"cleared":cleared,"definition_verified":definition_verified,
                "first_reward_received_icon":received_icon,"first_rewards_available":first_rewards_available,
                "clear_rewards":rewards,"weekday_available":weekday_available,"stage_unlocked":stage_unlocked,
                "story_quest_unlocked":story_quest_unlocked,"grand_key_required":grand_key_required}),
                )
            })
            .collect();
        Ok(Value::Object(entries))
    }

    pub fn story_quest_start_unlocked(
        &self,
        economy: &Value,
        quest_id: u32,
    ) -> Result<Option<bool>, String> {
        if !crate::quest::categories::StoryPart::has_quest_id_format(quest_id) {
            return Ok(None);
        }
        let sources = self.verified_quest_sources()?;
        let flags = crate::quest::storage::quest_clear_flags(economy)?;
        let failures = self.quest_file_failures();
        Ok(story_quest_unlock(flags, quest_id, |id| {
            quest_definition_verified(sources, &failures, id)
        }))
    }

    pub fn story_quest_viewing_unlocked(
        &self,
        economy: &Value,
        quest_id: u32,
    ) -> Result<Option<bool>, String> {
        if !crate::quest::categories::StoryPart::has_quest_id_format(quest_id) {
            return Ok(None);
        }
        let unlocked = self.story_quest_start_unlocked(economy, quest_id)?;
        let progress = crate::quest::progress::ProgressStatus::from_economy(economy)?;
        if progress.ownership_mode.is_none() {
            return Ok(Some(false));
        }
        if progress.story_unlock_all && self.quest_ready(&json!(quest_id))["ok"] == true {
            return Ok(Some(true));
        }
        Ok(unlocked)
    }

    pub fn unlocked_story_episodes(&self, economy: &Value) -> Result<Value, String> {
        let progress = crate::quest::progress::ProgressStatus::from_economy(economy)?;
        let sources = self.verified_quest_sources()?;
        let flags = crate::quest::storage::quest_clear_flags(economy)?;
        let read = crate::quest::storage::story_read_flags(economy)?;
        let failures = self.quest_file_failures();
        let episodes: Vec<_> = sources
            .quest_paths
            .keys()
            .copied()
            .filter(|&id| crate::quest::categories::StoryPart::has_quest_id_format(id))
            .filter(|&id| {
                progress.ownership_mode.is_some()
                    && ((progress.story_unlock_all && self.quest_ready(&json!(id))["ok"] == true)
                        || story_quest_unlock(flags, id, |id| {
                            quest_definition_verified(sources, &failures, id)
                        }) == Some(true))
            })
            .map(|id| json!({"quest_id":id,"read":read.contains_key(&id.to_string())}))
            .collect();
        Ok(json!(episodes))
    }

    pub fn revision_quest_status(&self) -> Value {
        self.revision_quests(false)
    }

    pub(super) fn revision_quests(&self, allow_unavailable_quests: bool) -> Value {
        let Some(candidate) = &self.candidate else {
            return self.status();
        };
        for (&id, path) in &candidate.quest_paths {
            let mut readiness = Self::known_quest_readiness(candidate, id);
            if allow_unavailable_quests
                && candidate
                    .blockers
                    .iter()
                    .all(|reason| reason == "missing_quest_json")
                && candidate.quest_blockers.get(&id).is_some_and(|blockers| {
                    !blockers.is_empty()
                        && blockers
                            .iter()
                            .all(|reason| matches!(reason.as_str(), "unavailable_quest_definition"))
                })
            {
                // Initial setup can defer a Quest that could not be acquired. Updates use the strict gate.
                continue;
            }
            if readiness["ok"] != true {
                readiness["quest_id"] = json!(id);
                if readiness["path"].is_null() {
                    readiness["path"] = json!(path);
                }
                return readiness;
            }
        }
        json!({"ok":true})
    }
}

fn blocked_skill_readiness(diagnostic: &str) -> Value {
    json!({"ok":false,"kind":"blocked_spec","code":"QUEST_SKILL_BLOCKED_SPEC",
        "diagnostic":diagnostic,"error":"このクエストには実行条件が未確定のSkillが含まれています。"})
}

impl Catalog {
    pub fn quest_reward_capacity(
        &self,
        id: u32,
        party_text: &str,
        cleared: bool,
    ) -> Result<Value, String> {
        use crate::quest::reward_capacity::{equipped_rewards, upper_bound_for};

        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or("編成を検証するMasterが未取得です。")?;
        let waves = sources
            .quest_waves
            .get(&id)
            .ok_or("検証済みのQuest配置がありません。")?;
        let enemies = sources
            .quest_enemies
            .get(&id)
            .ok_or("検証済みのQuest敵データがありません。")?;
        let fixed = sources
            .rewards
            .get(&id.to_string())
            .ok_or("検証済みの固定報酬がありません。")?;
        let party: crate::quest::party::QuestPartyData =
            crate::serialization::json::parse(party_text)?;
        party.validate(sources)?;
        let snapshot = party.snapshot();
        let (levels, members) = equipped_rewards(&snapshot, sources)?;
        let capacity = upper_bound_for(
            waves,
            enemies,
            if cleared { &[] } else { fixed },
            &levels,
            &members,
        )?;
        serde_json::to_value(capacity).map_err(|error| error.to_string())
    }
}
