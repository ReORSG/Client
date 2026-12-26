use super::Sources;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn validate_display_dictionary(
    skill: bool,
    text: &str,
    contains_id: impl Fn(&u32) -> bool,
) -> Result<BTreeMap<u32, Option<i32>>, String> {
    use game_logic::master_source::display::{self, DisplayKind};
    let kind = if skill {
        DisplayKind::Skill
    } else {
        DisplayKind::Character
    };
    let document: serde_json::Value = crate::serialization::json::parse(text)?;
    display::read(kind, document, contains_id).map(|master| master.presentation_values())
}

pub(super) fn validate_references(
    result: &mut Sources,
    files: &BTreeMap<String, String>,
) -> Result<(), String> {
    validate_gacha_references(result)?;
    let skills = result.skills.keys().copied().collect();
    let tactics = result.tactics.keys().copied().collect();
    for character in result.characters.values() {
        character.validate_references(&skills, &tactics)?;
    }
    let item_ids = result
        .items
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    for (id, path) in &result.quest_paths {
        let mut blockers = result.quest_blockers.remove(id).unwrap_or_default();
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
                if skill != 0 && !result.skills.contains_key(&skill) {
                    blockers.insert(format!("unresolved_enemy_skill:QuestID {id} EnemyID {enemy_id} {slot}={skill}: not in Skill Master"));
                }
            }
        }
        result
            .rewards
            .insert(id.to_string(), definition.clear_rewards);
        result.quest_enemies.insert(*id, definition.enemy_status);
        result.quest_waves.insert(*id, definition.waves);
        result.quest_blockers.insert(*id, blockers);
    }
    Ok(())
}

fn validate_gacha_references(result: &mut Sources) -> Result<(), String> {
    for (path, table) in &result.gacha_tables {
        let (kind, id) = crate::assets::gacha_source::identity(path)?;
        let mut blockers = BTreeSet::new();
        if let Err(error) = table.validate_character_ids(|id| result.characters.contains_key(id)) {
            blockers.insert(error);
        }
        if result
            .characters
            .values()
            .any(|character| character.bp == 0 && table.contains_character(character.id))
        {
            blockers.insert("invalid_gacha: initial BP0 CharacterID".into());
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
