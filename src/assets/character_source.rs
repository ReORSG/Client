use serde_json::Value;

pub(super) fn local_collection_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    path == "memorial/json/collection" || path.starts_with("memorial/json/collection/")
}

pub(crate) const COLLECTION_FILES: [&str; 4] = ["CUT.json", "STICK.json", "HIT.json", "SHOOT.json"];

pub(crate) fn collection_rarity(text: &str) -> Option<u8> {
    let collection: Value = crate::serialization::json::parse(text).ok()?;
    match collection["rank"].as_str()? {
        "NORMAL" => Some(0),
        "RARE" => Some(1),
        "SUPER RARE" => Some(2),
        "SUPER SUPER RARE" => Some(3),
        "ULTRA RARE" => Some(4),
        _ => None,
    }
}
pub use game_logic::master_source::character::*;

pub(super) fn party_label(character: &CharacterSource, collections: &Value) -> String {
    let id = character.id;
    let identity = match collection_name(id, collections) {
        Some(name) => format!("{name} / ID {id}"),
        None => format!("Character ID {id}"),
    };
    match character_flag_label(id) {
        Some(flag) => format!("{identity} (BP {}, {flag})", character.bp),
        None => format!("{identity} (BP {})", character.bp),
    }
}

fn character_flag_label(character_id: u32) -> Option<&'static str> {
    match character_flag(character_id) {
        0 => Some("通常"),
        1 => Some("神技"),
        2 => Some("鬼謀"),
        _ => None,
    }
}

pub(crate) fn collection_name(character_id: u32, collections: &Value) -> Option<&str> {
    // Display lookup: file = base / 1000; index = (base % 1000) - 1.
    let base = base_character_id(character_id);
    let file = match base / 1_000 {
        1 => "CUT",
        2 => "STICK",
        3 => "HIT",
        4 => "SHOOT",
        _ => return None,
    };
    let index = base.rem_euclid(1_000).checked_sub(1)? as usize;
    collections[file]["unitList"]
        .as_array()?
        .get(index)?
        .get("charaName")?
        .as_str()
        .filter(|name| !name.is_empty())
}

pub(crate) fn parse_name_collection(filename: &str, text: &str) -> Result<Value, String> {
    if !COLLECTION_FILES.contains(&filename) {
        return Err("未対応のキャラクター名称ファイル名です。".into());
    }
    let value: Value = crate::serialization::json::parse(text)?;
    if !value["unitList"]
        .as_array()
        .is_some_and(|units| units.iter().all(|unit| unit["charaName"].is_string()))
    {
        return Err("名称ファイルの unitList または charaName が不正です。".into());
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::{collection_name, parse, parse_name_collection, party_label};
    use serde_json::json;

    #[test]
    fn names_use_only_the_base_id_and_the_matching_collection() {
        let collections = json!({
            "CUT": {"unitList": [{"charaName": "Cut name"}, {"charaName": ""}, {"charaName": " Exact name "}]},
            "STICK": {"unitList": [{"charaName": "Stick name"}, {"charaName": 42}]},
        });
        assert_eq!(collection_name(1_311_001, &collections), Some("Cut name"));
        assert_eq!(collection_name(12_001, &collections), Some("Stick name"));
        assert_eq!(collection_name(1_003, &collections), Some(" Exact name "));
        for id in [1_000, 1_002, 1_004, 2_002, 3_001] {
            assert_eq!(collection_name(id, &collections), None);
        }
        let records = parse(concat!(
            "ID,Attribute,BP,HP,Attack,Defence,Speed,Skill,UF,Tactics1,Tactics2,Characteristic,KnightSkill,SupportSkill\n",
            "1001,0,13,100,1,1,1,1,0,0,0,0,0,0\n",
            "1311001,0,13,100,1,1,1,1,0,0,0,0,0,0\n",
            "21001,0,13,100,1,1,1,1,0,0,0,0,0,0\n",
        )).unwrap();
        assert_eq!(
            party_label(&records[&1001], &collections),
            "Cut name / ID 1001 (BP 13, 通常)"
        );
        assert_eq!(
            party_label(&records[&1_311_001], &collections),
            "Cut name / ID 1311001 (BP 13, 神技)"
        );
        assert_eq!(
            party_label(&records[&21_001], &serde_json::Value::Null),
            "Character ID 21001 (BP 13, 鬼謀)"
        );
    }

    #[test]
    fn name_collection_accepts_only_fixed_names_and_unambiguous_name_data() {
        let valid = r#"{"unitList":[{"charaName":"Name"}]}"#;
        assert!(parse_name_collection("CUT.json", valid).is_ok());
        for filename in ["../CUT.json", "cut.json", "123.json"] {
            assert!(parse_name_collection(filename, valid).is_err());
        }
        for invalid in [
            r#"{"unitList":[{"charaName":3}]}"#,
            r#"{"unitList":[{"charaName":"A","charaName":"B"}]}"#,
        ] {
            assert!(parse_name_collection("CUT.json", invalid).is_err());
        }
    }
}
