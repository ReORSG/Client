use super::party::MAX_REVISION;
use serde_json::{Value, json};

pub const REVISION_CONFLICT: &str = "編成の保存状態が変更されています。";
pub fn edit_members(input: &str) -> Result<Value, String> {
    use super::party::Member;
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
            party.formation_id = Some(id);
        }
        Edit::Add {
            position,
            character,
        } => {
            if !positions.contains(&position) {
                return Err("配置可能な位置を選んでください。".into());
            }
            let member = Member {
                character_id: character,
                position_no: position,
                ability_ids: [0, 0],
            };
            if let Ok(index) = member_at(position) {
                if party.members[index].character_id == character {
                    return serde_json::to_value(party).map_err(|error| error.to_string());
                }
                party.members[index] = member;
            } else {
                party.members.push(member);
            }
            super::party::validate_member_structure(&party.members)?;
        }
        Edit::Remove { position } => {
            let index = member_at(position)?;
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
            super::party::validate_member_structure(&party.members)?;
        }
    }
    serde_json::to_value(party).map_err(|error| error.to_string())
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Draft {
    formation_id: Option<u32>,
    members: Vec<super::party::Member>,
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
    let mut result = edited
        .as_object()
        .cloned()
        .ok_or("編成データが不正です。")?;
    result.insert("schema_version".into(), json!(3));
    // Each committed edit increments revision by exactly one; a new party starts at one.
    result.insert("revision".into(), json!(expected + 1));
    Ok(Value::Object(result))
}
