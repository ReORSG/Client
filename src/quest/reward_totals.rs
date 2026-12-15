use super::{
    data::{EnemyData, MAX_DROP_SLOTS, MAX_OFFLINE_AMOUNT},
    runtime::placement::PlannedEnemy,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry};

pub(super) const GOLD_ITEM_ID: u32 = 2;

pub(super) fn checked_reward_sum(total: u64, amount: u64) -> Option<u64> {
    // Combined reward amount = total so far + the next amount, within the offline limit.
    total
        .checked_add(amount)
        .filter(|&sum| sum <= MAX_OFFLINE_AMOUNT)
}

pub(super) fn configured_enemy_gold(
    enemy_status: &BTreeMap<String, EnemyData>,
    enemy_id: u32,
) -> Option<u64> {
    enemy_status
        .get(&enemy_id.to_string())
        .map(|status| u64::from(status.gold))
}

pub fn enemy_gold(
    waves: &[Vec<PlannedEnemy>],
    enemy_status: &BTreeMap<String, EnemyData>,
    evaluated: &BTreeSet<(u32, u8)>,
) -> Result<u64, String> {
    evaluated_enemy_gold(enemy_status, evaluated, |wave, position| {
        let index = wave.checked_sub(1).ok_or("Invalid reward wave")? as usize;
        let mut matches = waves
            .get(index)
            .ok_or("Unknown reward wave")?
            .iter()
            .filter(|enemy| enemy.slot == position);
        let enemy = matches
            .next()
            .ok_or("Reward enemy is missing from the wave plan")?;
        if matches.next().is_some() {
            return Err("Ambiguous reward enemy in the wave plan");
        }
        Ok(enemy.enemy.id)
    })
}

pub(super) fn evaluated_enemy_gold(
    enemy_status: &BTreeMap<String, EnemyData>,
    evaluated: &BTreeSet<(u32, u8)>,
    enemy_id: impl Fn(u32, u8) -> Result<u32, &'static str>,
) -> Result<u64, String> {
    let mut total = 0_u64;
    for &(wave, position) in evaluated {
        let gold = configured_enemy_gold(enemy_status, enemy_id(wave, position)?)
            .ok_or("Reward enemy has no status record")?;
        // Enemy Gold is the sum of each distinct evaluated enemy's configured Gold.
        total =
            checked_reward_sum(total, gold).ok_or("Quest Gold exceeds the safe integer limit")?;
    }
    Ok(total)
}

pub struct RewardMember {
    pub character_id: u32,
    pub episode_effect_level: Option<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RewardTotals {
    pub gold: u64,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RewardLine {
    pub item_id: u32,
    pub count: u64,
}

#[derive(Debug, Serialize)]
pub struct GoldBreakdown {
    pub enemy: u64,
    pub fixed: u64,
    pub drop: u64,
}

#[derive(Debug, Serialize)]
pub struct FinalizedRewards {
    pub fixed_rewards: Vec<RewardLine>,
    pub drops: Vec<RewardLine>,
    pub gold_reward: Option<RewardLine>,
    pub gold_breakdown: GoldBreakdown,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
    pub episode_participant_order: Vec<u32>,
}

pub fn finalize(
    enemy_gold: u64,
    fixed: &[RewardLine],
    drops: &[RewardLine],
    gold_effect_levels: &[u8],
    members: &[RewardMember],
) -> Result<FinalizedRewards, String> {
    finalize_lines(
        enemy_gold,
        fixed.iter().copied(),
        drops.iter().copied(),
        gold_effect_levels,
        members,
    )
}

pub(super) fn finalize_lines(
    enemy_gold: u64,
    fixed: impl Iterator<Item = RewardLine>,
    drops: impl ExactSizeIterator<Item = RewardLine>,
    gold_effect_levels: &[u8],
    members: &[RewardMember],
) -> Result<FinalizedRewards, String> {
    if drops.len() > MAX_DROP_SLOTS || enemy_gold > MAX_OFFLINE_AMOUNT {
        return Err("Invalid Quest reward input".into());
    }
    let (fixed_gold, fixed_rewards) = split_reward_lines(fixed)?;
    let (drop_gold, drops) = split_reward_lines(drops)?;
    let gold_breakdown = GoldBreakdown {
        enemy: enemy_gold,
        fixed: fixed_gold,
        drop: drop_gold,
    };
    // Unmodified Gold = eligible enemy Gold + fixed Gold + adopted drop Gold.
    let base_gold = gold_breakdown.enemy + gold_breakdown.fixed + gold_breakdown.drop;
    let totals = calculate(base_gold, gold_effect_levels, members)?;
    Ok(FinalizedRewards {
        fixed_rewards,
        drops,
        gold_reward: (totals.gold > 0).then_some(RewardLine {
            item_id: GOLD_ITEM_ID,
            count: totals.gold,
        }),
        gold_breakdown,
        episode_pt_by_character_id: totals.episode_pt_by_character_id,
        episode_participant_order: members.iter().map(|member| member.character_id).collect(),
    })
}

fn split_reward_lines(
    lines: impl Iterator<Item = RewardLine>,
) -> Result<(u64, Vec<RewardLine>), String> {
    let mut gold = 0_u64;
    let mut items = Vec::new();
    for line in lines {
        if line.item_id == 0 || !(1..=MAX_OFFLINE_AMOUNT).contains(&line.count) {
            return Err("Invalid Quest reward line".into());
        }
        if line.item_id == GOLD_ITEM_ID {
            gold = checked_reward_sum(gold, line.count)
                .ok_or("Quest Gold exceeds the safe integer limit")?;
        } else {
            items.push(line);
        }
    }
    Ok((gold, items))
}

pub(super) fn calculate(
    base_gold: u64,
    gold_effect_levels: &[u8],
    members: &[RewardMember],
) -> Result<RewardTotals, String> {
    if base_gold > MAX_OFFLINE_AMOUNT || members.is_empty() {
        return Err("Invalid Quest reward input".into());
    }
    // Gold = floor(base gold × (10 + sum of all active effect levels) / 10).
    let gold_factor = 10
        + gold_effect_levels
            .iter()
            .map(|&level| u128::from(level))
            .sum::<u128>();
    let gold = u128::from(base_gold) * gold_factor / 10;
    if gold > u128::from(MAX_OFFLINE_AMOUNT) {
        return Err("Quest Gold exceeds the safe integer limit".into());
    }
    let mut episode_pt_by_character_id = BTreeMap::new();
    for member in members {
        if member.character_id == u32::MAX {
            return Err("Invalid reward Character ID".into());
        }
        let Entry::Vacant(entry) = episode_pt_by_character_id.entry(member.character_id) else {
            return Err("Duplicate reward Character ID".into());
        };
        // Episode Pt = 100 + 25 × this character's effect level (zero if unequipped).
        entry.insert(100 + 25 * u64::from(member.episode_effect_level.unwrap_or(0)));
    }
    Ok(RewardTotals {
        gold: gold as u64,
        episode_pt_by_character_id,
    })
}
