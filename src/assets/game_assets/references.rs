use super::Sources;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn validate_display_dictionary(
    skill: bool,
    text: &str,
    contains_id: impl Fn(&u32) -> bool,
) -> Result<BTreeMap<u32, Option<i32>>, String> {
    let (section, fields): (&str, &[&str]) = if skill {
        ("skills", &["voice", "skillcost"])
    } else {
        ("characters", &["animationeffect"])
    };
    let document: serde_json::Value = crate::serialization::json::parse(text)?;
    let root = document.as_object().ok_or("invalid_display_dictionary")?;
    let records = document[section]
        .as_object()
        .ok_or("invalid_display_dictionary")?;
    if root.len() != 2 || document["schema_version"].as_u64() != Some(1) {
        return Err("invalid_display_dictionary".into());
    }
    let mut effects = BTreeMap::new();
    for (id, record) in records {
        let id = crate::serialization::json::canonical_u32(id)?;
        if (skill && id == 0) || !contains_id(&id) {
            return Err("invalid_display_reference".into());
        }
        let record = record.as_object().ok_or("invalid_display_record")?;
        if record.len() != fields.len()
            || !fields.iter().all(|field| {
                record.get(*field).is_some_and(|value| {
                    value.is_null()
                        || value
                            .as_i64()
                            .and_then(|v| i32::try_from(v).ok())
                            .is_some_and(|v| !skill || v >= 0)
                })
            })
        {
            return Err("invalid_display_record".into());
        }
        let field = if skill { "voice" } else { "animationeffect" };
        let value = record[field]
            .as_i64()
            .and_then(|value| i32::try_from(value).ok());
        effects.insert(id, value);
    }
    Ok(effects)
}

pub(super) fn validate_references(
    result: &mut Sources,
    files: &BTreeMap<String, String>,
) -> Result<(), String> {
    validate_gacha_references(result)?;
    for character in result.characters.values() {
        if character
            .loadout
            .skill_ids()
            .iter()
            .any(|id| !result.skills.contains_key(id))
        {
            return Err("invalid_reference: Character Skill/UF".into());
        }
        if character
            .loadout
            .tactics_ids()
            .iter()
            .any(|id| !result.tactics.contains_key(id))
        {
            return Err("invalid_reference: Character Tactics".into());
        }
    }
    let item_ids = result
        .items
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    result.rewards.retain(|key, _| {
        key.parse::<u32>()
            .is_ok_and(|id| result.quest_paths.contains_key(&id))
    });
    for (key, rewards) in &result.rewards {
        let id = crate::serialization::json::canonical_u32(key)?;
        if rewards.iter().any(|reward| {
            reward.item_id == 0
                || !(1..=crate::quest::data::MAX_OFFLINE_AMOUNT).contains(&reward.count)
                || !item_ids.contains(&reward.item_id)
        }) {
            result
                .quest_blockers
                .entry(id)
                .or_default()
                .insert("invalid_offline_reward".into());
        }
    }
    for (id, path) in &result.quest_paths {
        let mut blockers = result.quest_blockers.remove(id).unwrap_or_default();
        if !result.rewards.contains_key(&id.to_string()) {
            blockers.insert("quest_rewards_entry_missing".into());
        }
        let Some(text) = files.get(path) else {
            result.quest_blockers.insert(*id, blockers);
            continue;
        };
        let definition = match crate::quest::definition(text, &item_ids) {
            Ok(definition) => definition,
            Err(error) => {
                blockers.insert(format!("invalid_quest_definition:QuestID {id}: {error}"));
                result.quest_blockers.insert(*id, blockers);
                continue;
            }
        };
        for (enemy_id, enemy) in &definition.enemy_status {
            for (slot, skill) in [("skill1", enemy.skill1), ("skill2", enemy.skill2)] {
                if let Some(rule) = result
                    .skills
                    .get(&skill)
                    .and_then(|skill| skill.unresolved_rule())
                {
                    blockers.insert(format!("blocked_spec:{rule}:SkillID={skill}"));
                }
                if skill != 0 && !result.skills.contains_key(&skill) {
                    blockers.insert(format!("unresolved_enemy_skill:QuestID {id} EnemyID {enemy_id} {slot}={skill}: not in Skill Master"));
                }
            }
        }
        result.quest_enemies.insert(*id, definition.enemy_status);
        result.quest_waves.insert(*id, definition.waves);
        result.quest_blockers.insert(*id, blockers);
    }
    result.rewards.retain(|key, _| {
        key.parse::<u32>()
            .ok()
            .and_then(|id| result.quest_blockers.get(&id))
            .is_none_or(|reasons| !reasons.contains("invalid_offline_reward"))
    });
    result
        .quest_reward_sources
        .retain(|id, _| result.rewards.contains_key(id));
    Ok(())
}

fn validate_gacha_references(result: &mut Sources) -> Result<(), String> {
    for (path, table) in &result.gacha_tables {
        let (kind, id) = crate::assets::gacha_source::identity(path)?;
        let mut blockers = BTreeSet::new();
        if let Err(error) = table.validate_character_ids(|id| result.characters.contains_key(id)) {
            blockers.insert(error);
        }
        let (item, _) = kind.cost(1)?;
        if !result.items.contains_key(&item.to_string()) {
            blockers.insert(format!("missing_offline_item:{item}"));
        }
        if id != 0 {
            blockers.insert("not_in_scope:gacha_nonpermanent_operation".into());
        }
        result.gacha_blockers.insert(path.clone(), blockers);
    }
    for kind in ["rare", "normal"] {
        let path = format!("./assets/gacha/gacha_{kind}_0.json");
        if !result.gacha_blockers.contains_key(&path) {
            result
                .gacha_blockers
                .entry(path)
                .or_default()
                .insert("missing_gacha_table".into());
        }
    }
    Ok(())
}
