use super::super::party;
use super::{EQUIPMENT_SLOT_COUNT, MAX_REVISION, REVISION_CONFLICT};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(crate) const LAST_PARTY_MEMBER: &str = "パーティの最後の1体は解除できません。";
const HELPER_SLOT_CHARACTER_ID: u32 = 9_909_999;
const UNASSIGNED_OWNED_INSTANCE_ID: u64 = 0;

pub fn edit_members(input: &str) -> Result<Value, String> {
    let (mut party, action, positions): (Draft, Edit, Vec<u8>) =
        serde_json::from_str(input).map_err(|error| error.to_string())?;
    let member_at = |position| {
        party
            .members
            .iter()
            .position(|member| member.position_no == position)
            .ok_or("対象のメンバーがいません。")
    };
    match action {
        Edit::Formation { id } => {
            relocate_members(&mut party.members, &positions)?;
            party.formation_id = Some(id);
        }
        Edit::Add {
            position,
            character,
            instance,
        } => {
            if !positions.contains(&position) {
                return Err("配置可能な位置を選んでください。".into());
            }
            let member = DraftMember {
                character_id: character,
                owned_instance_id: instance,
                position_no: position,
                ability_ids: [0; EQUIPMENT_SLOT_COUNT],
            };
            if let Ok(index) = member_at(position) {
                if party.members[index].character_id == character
                    && party.members[index].owned_instance_id == instance
                {
                    return serde_json::to_value(party).map_err(|error| error.to_string());
                }
                party.members[index] = member;
            } else {
                party.members.push(member);
            }
            validate_draft(&party.members)?;
        }
        Edit::Remove { position } => {
            let index = member_at(position)?;
            if party.members.len() == 1 {
                return Err(LAST_PARTY_MEMBER.into());
            }
            party.members.remove(index);
        }
        Edit::Move { from, to } => {
            if !positions.contains(&from) || !positions.contains(&to) {
                return Err("移動可能な位置を選んでください。".into());
            }
            let index = member_at(from)?;
            let occupied = member_at(to).ok();
            party.members[index].position_no = to;
            if let Some(other) = occupied {
                party.members[other].position_no = from;
            }
        }
        Edit::Equip {
            position,
            slot,
            ability,
        } => {
            if !positions.contains(&position) {
                return Err("この位置のメンバーは解除のみ可能です。".into());
            }
            let index = member_at(position)?;
            *party.members[index]
                .ability_ids
                .get_mut(slot)
                .ok_or("無効なAbility枠です。")? = ability;
            validate_draft(&party.members)?;
        }
    }
    serde_json::to_value(party).map_err(|error| error.to_string())
}

fn relocate_members(members: &mut [DraftMember], positions: &[u8]) -> Result<(), String> {
    if positions.is_empty()
        || positions
            .iter()
            .any(|&position| game_logic::formation::Position::new(position).is_err())
    {
        return Err("配置可能な位置を確認できません。".into());
    }
    let valid: BTreeSet<_> = positions.iter().copied().collect();
    let mut vacant = valid.clone();
    let mut displaced = Vec::new();
    for (index, member) in members.iter().enumerate() {
        if !valid.contains(&member.position_no) {
            let helper = member.character_id == HELPER_SLOT_CHARACTER_ID
                && member.owned_instance_id == Some(UNASSIGNED_OWNED_INSTANCE_ID);
            displaced.push((!helper, member.position_no, index));
        } else {
            vacant.remove(&member.position_no);
        }
    }
    if vacant.len() < displaced.len() {
        return Err("変更先の陣形にメンバーを配置できる空きがありません。".into());
    }
    // Pair displaced members, ordered by (helper first, old GridID), with vacant GridIDs in ascending order.
    displaced.sort_unstable();
    for ((_, _, index), position) in displaced.into_iter().zip(vacant) {
        members[index].position_no = position;
    }
    Ok(())
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Draft {
    formation_id: Option<u32>,
    members: Vec<DraftMember>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct DraftMember {
    #[serde(skip_serializing_if = "Option::is_none")]
    owned_instance_id: Option<u64>,
    character_id: u32,
    position_no: u8,
    ability_ids: [u32; EQUIPMENT_SLOT_COUNT],
}

fn validate_draft(members: &[DraftMember]) -> Result<(), String> {
    if members.len() > party::MAX_OWNED_QUEST_MEMBERS {
        return Err(party::OWNED_MEMBER_LIMIT_ERROR.into());
    }
    let members = members
        .iter()
        .map(|member| party::Member {
            character_id: member.character_id,
            position_no: member.position_no,
            ability_ids: member.ability_ids,
            follower_character_ids: Default::default(),
        })
        .collect::<Vec<_>>();
    party::validate_member_structure(&members)
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Edit {
    Formation {
        id: u32,
    },
    Add {
        position: u8,
        character: u32,
        instance: Option<u64>,
    },
    Remove {
        position: u8,
    },
    Move {
        from: u8,
        to: u8,
    },
    Equip {
        position: u8,
        slot: usize,
        ability: u32,
    },
}

pub fn revision(value: &Value) -> Result<u64, &'static str> {
    value
        .as_u64()
        .filter(|v| *v < MAX_REVISION)
        .ok_or("編成Revisionが不正です。")
}
pub fn candidate(current: &Value, edited: &Value, expected: &Value) -> Result<Value, &'static str> {
    let expected = revision(expected)?;
    if current.is_null() {
        if expected != 0 {
            return Err(REVISION_CONFLICT);
        }
    } else if current["revision"].as_u64() != Some(expected) {
        return Err(REVISION_CONFLICT);
    }
    if edited["members"]
        .as_array()
        .is_some_and(|members| members.len() > party::MAX_OWNED_QUEST_MEMBERS)
    {
        return Err(party::OWNED_MEMBER_LIMIT_ERROR);
    }
    let mut result = edited
        .as_object()
        .cloned()
        .ok_or("編成データが不正です。")?;
    result.insert("schema_version".into(), json!(3));
    // Each committed edit increments revision by exactly one; a new party starts at one.
    result.insert("revision".into(), json!(expected + 1));
    Ok(Value::Object(result))
}
