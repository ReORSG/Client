//! Validated draw tables; persistence adapters must commit the whole operation atomically.
use game_logic::pseudorandom::Random;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const OWNERSHIP_LIMIT: u32 = 9_999;
const TEN_DRAWS: u32 = 10;
const HOLY_STONE_ITEM: u32 = 1;
const KNIGHT_POINT_ITEM: u32 = 3;
const HOLY_STONE_COST: u32 = 5;
const KNIGHT_POINT_COST: u32 = 100;

const BUTTON_DRAWS: [(&str, &str, u32); 3] = [
    ("rare_gacha_1", "rare", 1),
    ("rare_gacha_10", "rare", TEN_DRAWS),
    ("normal_gacha", "normal", 0),
];

pub fn button_names() -> impl Iterator<Item = &'static str> {
    BUTTON_DRAWS.into_iter().map(|(name, _, _)| name)
}

pub fn button_draw(name: &str) -> Option<(&'static str, u32)> {
    BUTTON_DRAWS
        .into_iter()
        .find_map(|(button, kind, draws)| (name == button).then_some((kind, draws)))
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub enum Currency {
    HolyStone,
    KnightPoint,
}

impl Currency {
    pub fn knight_point_draws(balance: u64) -> u32 {
        // Draws = min(10, floor(balance / points per draw)).
        (balance / u64::from(KNIGHT_POINT_COST)).min(u64::from(TEN_DRAWS)) as u32
    }

    pub fn cost(self, draws: u32) -> Result<(u32, u32), String> {
        let valid = match self {
            Self::HolyStone => matches!(draws, 1 | TEN_DRAWS),
            Self::KnightPoint => (1..=TEN_DRAWS).contains(&draws),
        };
        if !valid {
            return Err("invalid_gacha_draw_count".into());
        }
        let (item, unit_cost) = match self {
            Self::HolyStone => (HOLY_STONE_ITEM, HOLY_STONE_COST),
            Self::KnightPoint => (KNIGHT_POINT_ITEM, KNIGHT_POINT_COST),
        };
        // No bulk discount: required currency = number of draws * unit cost.
        Ok((item, draws * unit_cost))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Table {
    #[serde(rename = "R")]
    pub rare: Vec<u32>,
    #[serde(rename = "SR")]
    pub super_rare: Vec<u32>,
    #[serde(rename = "SSR")]
    pub super_super_rare: Vec<u32>,
    #[serde(rename = "UR")]
    pub ultra_rare: Vec<u32>,
}

pub fn identity(path: &str) -> Result<(Currency, u32), String> {
    let (currency, id) = table_path_parts(path).ok_or("invalid_gacha_path")?;
    Ok((currency, crate::serialization::json::canonical_u32(id)?))
}

pub(crate) fn table_path_parts(path: &str) -> Option<(Currency, &str)> {
    let file = path
        .strip_prefix("./assets/gacha/")?
        .strip_suffix(".json")?;
    if let Some(id) = file.strip_prefix("gacha_rare_") {
        Some((Currency::HolyStone, id))
    } else if let Some(id) = file.strip_prefix("gacha_normal_") {
        Some((Currency::KnightPoint, id))
    } else {
        None
    }
}

impl Table {
    pub fn draw(&self, currency: Currency, count: u32, seed: u64) -> Result<Vec<u32>, String> {
        currency.cost(count)?;
        let mut random = Random::new(seed);
        (1..=count)
            .map(|slot| {
                let guaranteed = matches!(currency, Currency::HolyStone) && slot == TEN_DRAWS;
                // Each rarity occupies a percent interval; the second roll is uniform over its candidates.
                let candidates = match (guaranteed, random.next_bounded(100)) {
                    (false, 0..=80) => &self.rare,
                    (false, 81..=93) | (true, 0..=87) => &self.super_rare,
                    (false, 94..=97) | (true, 88..=95) => &self.super_super_rare,
                    _ => &self.ultra_rare,
                };
                let bound =
                    u32::try_from(candidates.len()).map_err(|_| "Too many draw candidates")?;
                candidates
                    .get(random.next_bounded(bound) as usize)
                    .copied()
                    .ok_or_else(|| "Empty draw rarity".into())
            })
            .collect()
    }

    pub fn contains_character(&self, id: u32) -> bool {
        [
            &self.rare,
            &self.super_rare,
            &self.super_super_rare,
            &self.ultra_rare,
        ]
        .iter()
        .any(|entries| entries.contains(&id))
    }

    pub fn validate(&self, characters: &BTreeSet<u32>) -> Result<(), String> {
        self.validate_character_ids(|id| characters.contains(id))
    }

    pub(super) fn validate_character_ids(
        &self,
        contains_id: impl Fn(&u32) -> bool,
    ) -> Result<(), String> {
        let mut seen = BTreeSet::new();
        for entries in [
            &self.rare,
            &self.super_rare,
            &self.super_super_rare,
            &self.ultra_rare,
        ] {
            if entries.is_empty() {
                return Err("invalid_gacha: empty rarity".into());
            }
            for id in entries {
                if !contains_id(id) {
                    return Err("invalid_gacha: unknown CharacterID".into());
                }
                // Input duplicates are not authorization to invent weighted or cross-rarity rules.
                if !seen.insert(*id) {
                    return Err("invalid_gacha: duplicate CharacterID".into());
                }
            }
        }
        Ok(())
    }
}
