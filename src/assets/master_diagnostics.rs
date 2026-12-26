use std::collections::{BTreeMap, btree_map::Entry};

use serde::Serialize;

use super::game_assets::Manifest;
use super::{
    ability_source, character_source, formation_source, master_source, offline_item_source,
    tactics_source,
};
use crate::serialization::{csv, json};

#[derive(Serialize)]
pub struct DuplicateId<'a> {
    code: &'static str,
    master: &'static str,
    pub(crate) path: &'a str,
    id: u32,
    count: usize,
    positions: Vec<Position<'a>>,
    sha256: &'a str,
}

#[derive(Clone, Copy, Serialize)]
struct Position<'a> {
    path: &'a str,
    line: usize,
}

enum IdPositions<'a> {
    First(Position<'a>),
    Repeated(Vec<Position<'a>>),
}

impl<'a> IdPositions<'a> {
    fn record(&mut self, position: Position<'a>) {
        match self {
            Self::First(first) => *self = Self::Repeated(vec![*first, position]),
            Self::Repeated(positions) => positions.push(position),
        }
    }
}

pub const MASTER_KINDS: [&str; 6] = [
    "ability_csv",
    "character_csv",
    "formation_csv",
    "offline_item_csv",
    "skill_csv",
    "tactics_csv",
];

#[derive(Serialize)]
pub struct InvalidCsv<'a> {
    code: &'static str,
    master: &'static str,
    pub(crate) path: &'a str,
    sha256: &'a str,
    reason: String,
}

pub fn inspect<'a>(
    manifest: &'a Manifest,
    files: &BTreeMap<String, String>,
) -> (Vec<DuplicateId<'a>>, Vec<InvalidCsv<'a>>) {
    let mut duplicates = Vec::new();
    let mut invalid = Vec::new();
    for entry in &manifest.files {
        let (master, header): (_, &[_]) = match entry.kind.as_str() {
            "character_csv" => ("Character", &character_source::HEADER),
            "skill_csv" => ("Skill", &master_source::HEADER),
            "ability_csv" => ("Ability", &ability_source::HEADER),
            "tactics_csv" => ("Tactics", &tactics_source::HEADER),
            "formation_csv" => ("Formation", &formation_source::HEADER),
            "offline_item_csv" => ("OfflineItem", &offline_item_source::HEADER),
            _ => continue,
        };
        let Some(text) = files.get(&entry.path) else {
            continue;
        };
        let mut ids = BTreeMap::<u32, IdPositions<'_>>::new();
        let mut header_valid = false;
        // Complete records have reliable positions even if a later record is malformed.
        let syntax = csv::scan_rows(text, |line, row| {
            if line == 1 {
                header_valid = csv::matches_header(row, header);
            } else if header_valid
                && row.len() == header.len()
                && let Some(id) = master_id(master, &row[0])
            {
                let position = Position {
                    path: &entry.path,
                    line,
                };
                match ids.entry(id) {
                    Entry::Vacant(slot) => {
                        slot.insert(IdPositions::First(position));
                    }
                    Entry::Occupied(mut slot) => slot.get_mut().record(position),
                }
                if master == "Character"
                    && let Ok(bp) = csv::integer(&row[2])
                    && let Some(reason) = character_source::variant_error(id, bp)
                {
                    invalid.push(InvalidCsv {
                        code: "invalid_csv",
                        master,
                        path: &entry.path,
                        sha256: &entry.sha256,
                        reason: format!("line {line} CharacterID={id} BP={bp}: {reason}"),
                    });
                }
            }
        });
        if let Err(reason) = syntax {
            invalid.push(InvalidCsv {
                code: "invalid_csv",
                master,
                path: &entry.path,
                sha256: &entry.sha256,
                reason,
            });
        }
        duplicates.extend(
            ids.into_iter()
                .filter_map(|(id, positions)| match positions {
                    IdPositions::First(_) => None,
                    IdPositions::Repeated(positions) => Some((id, positions)),
                })
                .map(|(id, positions)| DuplicateId {
                    code: "duplicate_id",
                    master,
                    path: &entry.path,
                    id,
                    count: positions.len(),
                    positions,
                    sha256: &entry.sha256,
                }),
        );
    }
    duplicates.sort_by_key(|group| (group.master, group.id));
    (duplicates, invalid)
}

fn master_id(master: &str, raw: &str) -> Option<u32> {
    let id = if master == "OfflineItem" {
        json::canonical_u32(raw)
    } else {
        csv::integer(raw)
    }
    .ok()?;
    match master {
        "Ability" | "Skill" if id == 0 || id == u32::MAX => None,
        "Character" if id == u32::MAX => None,
        "Tactics" if id == 0 || id > u32::from(u16::MAX) => None,
        "OfflineItem" if id == 0 => None,
        _ => Some(id),
    }
}
