use super::{RestoredWave, WaveEndDecision};
use crate::{
    assets::game_assets::Sources,
    quest::{
        party::Snapshot,
        reward_capacity,
        reward_totals::{self, RewardLine},
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

impl RestoredWave {
    pub fn quest_run_id(&self) -> Result<u64, String> {
        self.checkpoint_basis["quest_run_id"]
            .as_u64()
            .ok_or_else(|| "Missing Quest run ID".into())
    }

    pub fn final_rewards(&self, sources: &Sources, cleared: bool) -> Result<Value, String> {
        if self.ending.outcome != Some(WaveEndDecision::QuestClear) || !self.ending.retirement_done
        {
            return Err("Quest clear retirement has not finished".into());
        }
        let enemies = sources
            .quest_enemies
            .get(&self.quest_id)
            .ok_or("Missing Quest enemies")?;
        let fixed = sources
            .rewards
            .get(&self.quest_id.to_string())
            .ok_or("Missing Quest fixed rewards")?;
        let party = Snapshot::deserialize(&self.checkpoint_basis["party_snapshot"])
            .map_err(|error| error.to_string())?;
        let run_id = self.quest_run_id()?;
        let evaluated: BTreeSet<_> = self
            .drops
            .drop_evaluated_enemies
            .iter()
            .map(|enemy| (enemy.wave_index, enemy.enemy_position))
            .collect();
        let enemy_gold = reward_totals::evaluated_enemy_gold(enemies, &evaluated, |wave, slot| {
            let index = wave.checked_sub(1).ok_or("Invalid reward wave")? as usize;
            let plan = self
                .plans
                .get(index)
                .filter(|plan| plan.wave_index == wave)
                .ok_or("Unknown reward wave")?;
            plan.enemies
                .iter()
                .find(|enemy| enemy.identity.formation_slot_id == slot)
                .map(|enemy| enemy.identity.enemy_id)
                .ok_or("Reward enemy is missing from the wave plan")
        })?;
        let fixed = fixed.iter().filter(|_| !cleared).map(|line| RewardLine {
            item_id: line.item_id,
            count: line.count,
        });
        let drops = self.drops.drop_results.iter().map(|line| RewardLine {
            item_id: line.item_id,
            count: line.count,
        });
        let helper_position = if let Some(record) = self.checkpoint_basis.get("quest_helper") {
            let helper =
                super::QuestHelper::deserialize(record).map_err(|error| error.to_string())?;
            helper.validate_members(&party)?;
            Some(helper.position_no)
        } else {
            None
        };
        let (gold_levels, members) =
            reward_capacity::equipped_rewards_with_helper(&party, sources, helper_position)?;
        let rewards =
            reward_totals::finalize_lines(enemy_gold, fixed, drops, &gold_levels, &members)?;
        Ok(json!({"quest_id":self.quest_id, "quest_run_id":run_id, "rewards":rewards}))
    }
}
