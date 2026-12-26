use super::{
    Definition,
    data::{EnemyData, MAX_DROP_SLOTS, Reward},
    party::Snapshot,
    placement::{Enemy, Placement},
    reward_totals::{
        GOLD_ITEM_ID, RewardMember, calculate, checked_reward_sum, configured_enemy_gold,
    },
};
use crate::assets::game_assets::Sources;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
pub struct Capacity {
    pub item_amounts: BTreeMap<u32, u64>,
    pub episode_pt_by_character_id: BTreeMap<u32, u64>,
}

pub fn equipped_rewards(
    party: &Snapshot,
    sources: &Sources,
) -> Result<(Vec<u8>, Vec<RewardMember>), String> {
    equipped_rewards_with_helper(party, sources, None)
}

pub(super) fn equipped_rewards_with_helper(
    party: &Snapshot,
    sources: &Sources,
    helper_position: Option<u8>,
) -> Result<(Vec<u8>, Vec<RewardMember>), String> {
    party.validate_with_helper(sources, helper_position)?;
    let mut gold = Vec::new();
    let mut members = Vec::new();
    for member in &party.members {
        let mut episode_effect_level = None;
        for id in member.ability_ids.iter().filter(|id| **id != 0) {
            let ability = &sources.abilities[id];
            if ability.condition != "ON_QUEST_REWARD" {
                continue;
            }
            match ability.effect.as_str() {
                "BUFF_QUEST_GOLD" => gold.push(ability.effect_level),
                "BUFF_QUEST_EPISODE_PT" => episode_effect_level = Some(ability.effect_level),
                _ => {}
            }
        }
        if Some(member.position_no) != helper_position {
            members.push(RewardMember {
                character_id: member.character_id,
                episode_effect_level,
            });
        }
    }
    Ok((gold, members))
}

fn add_amount(amounts: &mut BTreeMap<u32, u64>, id: u32, amount: u64) -> Result<(), String> {
    let sum = amounts.entry(id).or_default();
    // An Item upper bound is the sum of its possible reward sources.
    *sum = checked_reward_sum(*sum, amount)
        .ok_or_else(|| format!("Quest報酬の上界が上限を超えています: Item #{id}"))?;
    Ok(())
}

fn inspect_enemy(
    enemy_status: &BTreeMap<String, EnemyData>,
    enemy: &Enemy,
    drop_max: &mut BTreeMap<u32, u64>,
) -> Result<u64, String> {
    for (&id, candidate) in &enemy.drop {
        if candidate.probability > 0.0 {
            // Keep the largest possible single drop count for each Item, independent of Wave.
            let count = drop_max.entry(id).or_default();
            *count = (*count).max(candidate.count);
        }
    }
    configured_enemy_gold(enemy_status, enemy.id)
        .ok_or_else(|| "Questの敵データがありません".into())
}

pub fn upper_bound(
    definition: &Definition,
    fixed: &[Reward],
    gold_levels: &[u8],
    members: &[RewardMember],
) -> Result<Capacity, String> {
    upper_bound_for(
        &definition.waves,
        &definition.enemy_status,
        fixed,
        gold_levels,
        members,
    )
}

pub(crate) fn upper_bound_for(
    waves: &[Placement],
    enemy_status: &BTreeMap<String, EnemyData>,
    fixed: &[Reward],
    gold_levels: &[u8],
    members: &[RewardMember],
) -> Result<Capacity, String> {
    let mut amounts = BTreeMap::new();
    let mut drop_max = BTreeMap::new();
    for reward in fixed {
        if reward.item_id == 0 || reward.count == 0 {
            return Err("Invalid fixed reward".into());
        }
        add_amount(&mut amounts, reward.item_id, reward.count)?;
    }
    for wave in waves {
        match wave {
            Placement::Fixed(entries) => {
                for entry in entries {
                    add_amount(
                        &mut amounts,
                        GOLD_ITEM_ID,
                        inspect_enemy(enemy_status, &entry.enemy, &mut drop_max)?,
                    )?;
                }
            }
            Placement::Auto {
                max_count,
                candidates,
                ..
            } => {
                let mut max_gold = 0;
                for candidate in candidates {
                    max_gold = max_gold.max(inspect_enemy(enemy_status, candidate, &mut drop_max)?);
                }
                // Automatic Wave Gold upper bound = spawn limit times the highest candidate Gold.
                let gold = max_gold
                    .checked_mul(u64::from(*max_count))
                    .ok_or("Enemy Gold overflow")?;
                add_amount(&mut amounts, GOLD_ITEM_ID, gold)?;
            }
        }
    }
    for (id, maximum) in drop_max {
        // The per-item upper bound is the largest single drop count times the slot limit.
        let upper = maximum
            .checked_mul(MAX_DROP_SLOTS as u64)
            .ok_or("Quest drop amount overflow")?;
        add_amount(&mut amounts, id, upper)?;
    }
    let totals = calculate(
        amounts.remove(&GOLD_ITEM_ID).unwrap_or(0),
        gold_levels,
        members,
    )?;
    if totals.gold > 0 {
        amounts.insert(GOLD_ITEM_ID, totals.gold);
    }
    Ok(Capacity {
        item_amounts: amounts,
        episode_pt_by_character_id: totals.episode_pt_by_character_id,
    })
}
