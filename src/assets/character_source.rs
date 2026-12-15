use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

use crate::{quest::data::CharacterLoadout, serialization::csv};

const MAX_ATTRIBUTE: u8 = 3;
const MAX_SPEED: u8 = 32;
const MAX_BP: u8 = 99;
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
pub(super) const HEADER: [&str; 14] = [
    "ID",
    "Attribute",
    "BP",
    "HP",
    "Attack",
    "Defence",
    "Speed",
    "Skill",
    "UF",
    "Tactics1",
    "Tactics2",
    "Characteristic",
    "KnightSkill",
    "SupportSkill",
];

#[derive(Clone, Serialize)]
pub struct CharacterSource {
    pub id: u32,
    pub attribute: u8,
    pub bp: u8,
    pub hp: u32,
    pub attack: u16,
    pub defense: u16,
    pub speed: u8,
    pub loadout: CharacterLoadout,
}

impl CharacterSource {
    pub(super) fn party_label(&self, collections: &Value) -> String {
        let id = self.id;
        let identity = match collection_name(id, collections) {
            Some(name) => format!("{name} / ID {id}"),
            None => format!("Character ID {id}"),
        };
        match character_flag_label(id) {
            Some(flag) => format!("{identity} (BP {}, {flag})", self.bp),
            None => format!("{identity} (BP {})", self.bp),
        }
    }

    pub fn battle_stats(
        &self,
    ) -> Result<game_logic::model::PartyCharacterStatus, game_logic::Error> {
        use game_logic::model::{PartyCharacterStatus, SpeedRank};

        // Initial maximum HP is the source HP converted once to battle f32.
        Ok(PartyCharacterStatus {
            id: self.id,
            max_hp: self.hp as f32,
            attack: f32::from(self.attack),
            defense: f32::from(self.defense),
            speed: SpeedRank::try_from(u32::from(self.speed))?,
        })
    }
}

pub(crate) fn base_character_id(character_id: u32) -> u32 {
    // The last four decimal digits identify the base character: base = ID % 10000.
    character_id % 10_000
}

fn character_flag_label(character_id: u32) -> Option<&'static str> {
    match character_flag(character_id) {
        0 => Some("通常"),
        1 => Some("神技"),
        2 => Some("鬼謀"),
        _ => None,
    }
}

fn character_flag(character_id: u32) -> u32 {
    // The digit immediately before the base ID is the flag: (ID / 10000) % 10.
    (character_id / 10_000) % 10
}

pub(crate) fn character_id_error(id: u32) -> Option<&'static str> {
    match () {
        _ if id / 100_000 > u32::from(MAX_BP) => {
            Some("CharacterID exceeds the supported digit range")
        }
        _ if character_flag(id) > 2 => Some("unsupported CharacterID flag"),
        _ if base_character_id(id) < 1_000 => Some("CharacterID base ID must have four digits"),
        _ => None,
    }
}

pub(super) fn variant_error(id: u32, bp: u8) -> Option<&'static str> {
    // The leading variant BP is ID / 100000 and must match the actual BP when nonzero.
    let variant_bp = id / 100_000;
    character_id_error(id).or_else(|| {
        (variant_bp != 0 && variant_bp != u32::from(bp))
            .then_some("CharacterID variant BP does not match BP")
    })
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

pub fn parse(text: &str) -> Result<BTreeMap<u32, CharacterSource>, String> {
    let mut records = BTreeMap::new();
    for (index, row) in csv::records(text, HEADER)?.into_iter().enumerate() {
        let [
            id,
            attribute,
            bp,
            hp,
            attack,
            defense,
            speed,
            skill,
            uf,
            tactics1,
            tactics2,
            characteristic,
            knight_skill,
            support_skill,
        ] = row;
        let record = CharacterSource {
            id: csv::integer(&id)?,
            attribute: csv::integer(&attribute)?,
            bp: csv::integer(&bp)?,
            hp: csv::integer(&hp)?,
            attack: csv::integer(&attack)?,
            defense: csv::integer(&defense)?,
            speed: csv::integer(&speed)?,
            loadout: CharacterLoadout {
                skill: csv::integer(&skill)?,
                uf: csv::integer(&uf)?,
                tactics1: csv::integer(&tactics1)?,
                tactics2: csv::integer(&tactics2)?,
                characteristic: csv::integer(&characteristic)?,
                knight_skill: csv::integer(&knight_skill)?,
                support_skill: csv::integer(&support_skill)?,
            },
        };
        if let Some(reason) = variant_error(record.id, record.bp) {
            return Err(format!(
                "invalid_csv: line {} CharacterID={} BP={}: {reason}",
                index + 2,
                record.id,
                record.bp
            ));
        }
        if record.loadout.has_duplicate_skills() {
            return Err(format!(
                "invalid_csv: CharacterID={} duplicate SkillID",
                record.id
            ));
        }
        if record.id == u32::MAX
            || record.attribute > MAX_ATTRIBUTE
            || record.speed > MAX_SPEED
            || record.bp > MAX_BP
            || record.hp == 0
            || record.loadout.skill_ids().contains(&u32::MAX)
        {
            return Err(format!(
                "invalid_csv: CharacterID={} invalid value",
                record.id
            ));
        }
        if records.insert(record.id, record).is_some() {
            return Err("invalid_csv: duplicate CharacterID".into());
        }
    }
    if records.is_empty() {
        return Err("invalid_csv: empty Character master".into());
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::{collection_name, parse, parse_name_collection};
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
            records[&1001].party_label(&collections),
            "Cut name / ID 1001 (BP 13, 通常)"
        );
        assert_eq!(
            records[&1_311_001].party_label(&collections),
            "Cut name / ID 1311001 (BP 13, 神技)"
        );
        assert_eq!(
            records[&21_001].party_label(&serde_json::Value::Null),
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
