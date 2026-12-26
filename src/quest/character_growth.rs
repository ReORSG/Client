use game_logic::model::{CharacterAttribute, Rarity, SpeedRank};

const CHARACTER_TYPE_DIGIT: u64 = 10_000;
const DECIMAL_RADIX: u64 = 10;
const NORMAL_LEVEL_LIMIT: u64 = 99;
const SPECIAL_LEVEL_LIMIT: u64 = 120;
pub const MAX_AWAKENINGS: u64 = 3;
const LEVEL_EXPERIENCE_BASE: u64 = 1_000;
const LEVEL_EXPERIENCE_STEP: u64 = 10;
const GOLD_PER_LEVEL_PER_MATERIAL: u64 = 10;
const ATTRIBUTE_MATCH_NUMERATOR: u64 = 3;
const ATTRIBUTE_MATCH_DENOMINATOR: u64 = 2;
const BASE_STAT_PERCENT: u64 = 100;
const AWAKENING_STAT_PERCENT: u64 = 10;

pub fn maximum_level(character_id: u64) -> Option<u64> {
    if character_id == 0 || character_id >= u64::from(u32::MAX) {
        return None;
    }
    match character_id / CHARACTER_TYPE_DIGIT % DECIMAL_RADIX {
        0 => Some(NORMAL_LEVEL_LIMIT),
        1 | 2 => Some(SPECIAL_LEVEL_LIMIT),
        _ => None,
    }
}

pub fn experience_for_next_level(character_id: u64, current_level: u64) -> Option<u64> {
    let maximum = maximum_level(character_id)?;
    if !(1..maximum).contains(&current_level) {
        return None;
    }
    // Required experience = 1000 + 10 × (current level + 1).
    Some(LEVEL_EXPERIENCE_BASE + LEVEL_EXPERIENCE_STEP * (current_level + 1))
}

pub fn enhancement_gold_cost(
    character_id: u64,
    current_level: u64,
    material_count: u64,
) -> Option<u64> {
    if !(1..=maximum_level(character_id)?).contains(&current_level) || material_count == 0 {
        return None;
    }
    // Gold cost = target level before enhancement × 10 × material count.
    current_level
        .checked_mul(GOLD_PER_LEVEL_PER_MATERIAL)?
        .checked_mul(material_count)
}

#[derive(Debug, PartialEq, Eq)]
pub struct ExperienceProgress {
    pub level: u64,
    pub experience: u64,
}

pub fn advance_experience(
    character_id: u64,
    mut level: u64,
    mut experience: u64,
    mut gained: u64,
) -> Option<ExperienceProgress> {
    let maximum = maximum_level(character_id)?;
    if !(1..=maximum).contains(&level) || (level == maximum && experience != 0) {
        return None;
    }
    while level < maximum {
        let required = experience_for_next_level(character_id, level)?;
        if experience >= required {
            return None;
        }
        // Remaining experience = next-level requirement minus accumulated experience.
        let remaining = required - experience;
        if gained < remaining {
            return Some(ExperienceProgress {
                level,
                experience: experience + gained,
            });
        }
        gained -= remaining;
        level += 1;
        experience = 0;
    }
    Some(ExperienceProgress {
        level,
        experience: 0,
    })
}

const N_EXPERIENCE: u64 = 100;
const R_EXPERIENCE: u64 = 500;
const SR_EXPERIENCE: u64 = 1_000;
const SSR_EXPERIENCE: u64 = 5_000;
const UR_EXPERIENCE: u64 = 10_000;

pub fn character_material_experience(
    material_id: u64,
    rarity: Rarity,
    level: u64,
    target_attribute: CharacterAttribute,
    material_attribute: CharacterAttribute,
) -> Option<u64> {
    if !(1..=maximum_level(material_id)?).contains(&level) {
        return None;
    }
    let base = match rarity {
        Rarity::N => N_EXPERIENCE,
        Rarity::R => R_EXPERIENCE,
        Rarity::Sr => SR_EXPERIENCE,
        Rarity::Ssr => SSR_EXPERIENCE,
        Rarity::Ur => UR_EXPERIENCE,
    };
    // Material experience = rarity base × material level × attribute match multiplier.
    Some(attribute_experience(
        base * level,
        target_attribute,
        material_attribute,
    ))
}

pub enum EnhancementKuuGrade {
    Normal,
    Plus,
    DoublePlus,
}

const KUU_EXPERIENCE: u64 = 5_000;
const KUU_PLUS_EXPERIENCE: u64 = 7_500;
const KUU_DOUBLE_PLUS_EXPERIENCE: u64 = 10_000;

pub fn kuu_material_experience(
    grade: EnhancementKuuGrade,
    target_attribute: CharacterAttribute,
    material_attribute: CharacterAttribute,
) -> u64 {
    let base = match grade {
        EnhancementKuuGrade::Normal => KUU_EXPERIENCE,
        EnhancementKuuGrade::Plus => KUU_PLUS_EXPERIENCE,
        EnhancementKuuGrade::DoublePlus => KUU_DOUBLE_PLUS_EXPERIENCE,
    };
    attribute_experience(base, target_attribute, material_attribute)
}

fn attribute_experience(
    base: u64,
    target: CharacterAttribute,
    material: CharacterAttribute,
) -> u64 {
    if target == material {
        // All specified base experience values are even, so the 3/2 product is exact.
        base * ATTRIBUTE_MATCH_NUMERATOR / ATTRIBUTE_MATCH_DENOMINATOR
    } else {
        base
    }
}

pub fn awakening_stat_percent(awakenings: u64) -> Option<u64> {
    // Percentage of the unawakened stat = 100 + 10 × awakening count.
    (awakenings <= MAX_AWAKENINGS).then(|| BASE_STAT_PERCENT + AWAKENING_STAT_PERCENT * awakenings)
}

pub fn growth_stat(
    character_id: u64,
    level: u64,
    awakenings: u64,
    initial: u32,
    master_maximum: u32,
) -> Option<u64> {
    let maximum_level = maximum_level(character_id)?;
    if !(1..=maximum_level).contains(&level) {
        return None;
    }
    let percent = awakening_stat_percent(awakenings)?;
    if level == maximum_level && awakenings == MAX_AWAKENINGS {
        return Some(u64::from(master_maximum));
    }
    let maximum_percent = awakening_stat_percent(MAX_AWAKENINGS)?;
    // Unawakened maximum = floor(master maximum / 1.3).
    let unawakened_maximum = u64::from(master_maximum) * BASE_STAT_PERCENT / maximum_percent;
    // Current unawakened stat = floor(((Lmax-L)*initial + (L-1)*unawakened maximum) / (Lmax-1)).
    let unawakened = ((maximum_level - level) * u64::from(initial)
        + (level - 1) * unawakened_maximum)
        / (maximum_level - 1);
    // Final stat = floor(current unawakened stat × (100 + 10 × awakenings) / 100).
    Some(unawakened * percent / BASE_STAT_PERCENT)
}

pub fn awakening_speed(
    initial: SpeedRank,
    maximum: SpeedRank,
    awakenings: u64,
) -> Option<SpeedRank> {
    if awakenings > MAX_AWAKENINGS || initial < maximum {
        return None;
    }
    if awakenings == MAX_AWAKENINGS {
        return Some(maximum);
    }
    // Faster ranks have smaller discriminants. The first two steps use floor((initial - maximum) / 3).
    let initial = initial as u64;
    let step = (initial - maximum as u64) / MAX_AWAKENINGS;
    SpeedRank::try_from((initial - step * awakenings) as u32).ok()
}
