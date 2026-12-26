use super::{data::MAX_OFFLINE_AMOUNT, runtime::placement::BOARD_SIZE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct OccupiedSlots([bool; BOARD_SIZE as usize]);

impl OccupiedSlots {
    pub(super) fn insert(&mut self, slot: u8) -> bool {
        // Board slots are numbered from one, so the array index is slot − 1.
        slot.checked_sub(1)
            .and_then(|index| self.0.get_mut(usize::from(index)))
            .is_some_and(|occupied| !std::mem::replace(occupied, true))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Drop {
    pub probability: f32,
    pub count: u64,
}

impl Drop {
    pub(crate) fn is_valid(&self) -> bool {
        (0.0..=1.0).contains(&self.probability) && (1..=MAX_OFFLINE_AMOUNT).contains(&self.count)
    }
}

pub struct Enemy {
    pub id: u32,
    pub bosstype: u8,
    pub drop: BTreeMap<u32, Drop>,
}

pub(crate) const MAX_BOSSES_PER_WAVE: usize = 1;

pub struct FixedEnemy {
    pub enemy: Enemy,
    pub slot: u8,
    pub multi: Vec<u8>,
}

pub enum Placement {
    Fixed(Vec<FixedEnemy>),
    Auto {
        min_count: u8,
        max_count: u8,
        candidates: Vec<Enemy>,
    },
}

impl Placement {
    pub(super) fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::Fixed(enemies) => {
                if enemies.is_empty() || enemies.len() > usize::from(BOARD_SIZE) {
                    return Err("Invalid fixed Quest enemy count");
                }
                if enemies
                    .iter()
                    .filter(|entry| entry.enemy.bosstype != 0)
                    .count()
                    > MAX_BOSSES_PER_WAVE
                {
                    return Err("More than one Quest boss in a Wave");
                }
                let mut occupied = OccupiedSlots::default();
                for enemy in enemies {
                    for &slot in std::iter::once(&enemy.slot).chain(&enemy.multi) {
                        if !occupied.insert(slot) {
                            return Err("Invalid fixed Quest enemy occupancy");
                        }
                    }
                }
            }
            Self::Auto {
                min_count,
                max_count,
                candidates,
            } => {
                if *min_count == 0
                    || min_count > max_count
                    || *max_count > BOARD_SIZE
                    || candidates.is_empty()
                    || u32::try_from(candidates.len()).is_err()
                {
                    return Err("Invalid automatic Quest placement");
                }
                // Automatic placement draws candidates with replacement, so one boss candidate
                // can produce multiple bosses whenever more than one enemy may be drawn.
                if usize::from(*max_count) > MAX_BOSSES_PER_WAVE
                    && candidates.iter().any(|enemy| enemy.bosstype != 0)
                {
                    return Err(
                        "Automatic placement can produce more than one Quest boss in a Wave",
                    );
                }
            }
        }
        Ok(())
    }
}
