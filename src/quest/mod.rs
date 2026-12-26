//! JSON adapters and lifecycle gates. Combat calculations belong to GameLogic.
use self::placement::{Drop, Enemy, FixedEnemy, Placement};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

pub(crate) mod hit_options;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wave {
    placement: PlacementWire,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum PlacementWire {
    Fixed {
        slots: BTreeMap<String, FixedWire>,
    },
    Auto {
        min_count: u8,
        max_count: u8,
        candidates: Vec<EnemyWire>,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnemyWire {
    id: u32,
    drop: BTreeMap<String, Drop>,
    bosstype: u8,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FixedWire {
    id: u32,
    multi: Vec<u8>,
    drop: BTreeMap<String, Drop>,
    bosstype: u8,
}

fn enemy(
    id: u32,
    drops: BTreeMap<String, Drop>,
    bosstype: u8,
    enemies: &BTreeSet<u32>,
    items: &BTreeSet<u32>,
) -> Result<Enemy, String> {
    if !enemies.contains(&id) {
        return Err(format!("unknown EnemyID {id}"));
    }
    if bosstype > 3 {
        return Err(format!("EnemyID {id}: invalid bosstype"));
    }
    let mut result = BTreeMap::new();
    for (key, drop) in drops {
        let id = crate::serialization::json::canonical_u32(&key)?;
        if id == 0 || !items.contains(&id) {
            return Err(format!("unknown OfflineItemID {id}"));
        }
        if !drop.is_valid() {
            return Err(format!("invalid drop for OfflineItemID {id}"));
        }
        result.insert(id, drop);
    }
    if bosstype != 0 && !result.values().any(|drop| drop.probability > 0.0) {
        return Err(format!(
            "EnemyID {id}: boss requires a positive drop weight"
        ));
    }
    Ok(Enemy {
        id,
        bosstype,
        drop: result,
    })
}

pub struct Definition {
    pub clear_rewards: Vec<data::Reward>,
    pub enemy_status: BTreeMap<String, data::EnemyData>,
    pub waves: Vec<Placement>,
}

const MAX_FIXED_CLEAR_REWARDS: usize = 1;

pub fn definition(text: &str, items: &BTreeSet<u32>) -> Result<Definition, String> {
    let mut wire: BTreeMap<String, serde_json::Value> = crate::serialization::json::parse(text)?;
    let clear_rewards: Vec<data::Reward> = serde_json::from_value(
        wire.remove("clear_rewards")
            .ok_or("missing clear_rewards")?,
    )
    .map_err(|error| format!("invalid clear_rewards: {error}"))?;
    if clear_rewards.len() > MAX_FIXED_CLEAR_REWARDS {
        return Err("invalid clear_rewards: at most one fixed clear reward is allowed".into());
    }
    for (index, reward) in clear_rewards.iter().enumerate() {
        if reward.item_id == 0
            || !items.contains(&reward.item_id)
            || !(1..=data::MAX_OFFLINE_AMOUNT).contains(&reward.count)
        {
            return Err(format!(
                "invalid clear_rewards[{index}]: ItemID {} or count {}",
                reward.item_id, reward.count
            ));
        }
    }
    let records: BTreeMap<String, serde_json::Value> =
        serde_json::from_value(wire.remove("enemy_status").ok_or("missing enemy_status")?)
            .map_err(|e| e.to_string())?;
    let mut enemies = BTreeSet::new();
    let mut enemy_status = BTreeMap::new();
    for (id, record) in records {
        enemies.insert(crate::serialization::json::canonical_u32(&id)?);
        for field in ["skill1", "skill2"] {
            let value = &record[field];
            if value.as_u64().is_none_or(|id| id >= u64::from(u32::MAX)) {
                return Err(format!(
                    "EnemyID {id} {field}={value}: expected a JSON integer in 0..u32::MAX"
                ));
            }
        }
        if record["skill1"] != 0 && record["skill1"] == record["skill2"] {
            return Err(format!(
                "EnemyID {id} skill2={}: duplicates skill1",
                record["skill2"]
            ));
        }
        let data: data::EnemyData =
            serde_json::from_value(record).map_err(|error| format!("EnemyID {id}: {error}"))?;
        data.validate()
            .map_err(|error| format!("EnemyID {id}: {error}"))?;
        enemy_status.insert(id, data);
    }
    if wire.is_empty() {
        return Err("quest has no waves".into());
    }
    let mut ordered = BTreeMap::new();
    for (key, wave) in wire {
        let suffix = key.strip_prefix("wave").ok_or("invalid wave key")?;
        let number = crate::serialization::json::canonical_u32(suffix)?;
        if number == 0 {
            return Err("wave numbers start at 1".into());
        }
        let wave: Wave = serde_json::from_value(wave).map_err(|e| e.to_string())?;
        ordered.insert(number, wave);
    }
    let mut result = Vec::new();
    for (index, (number, wave)) in ordered.into_iter().enumerate() {
        if u32::try_from(index + 1).map_err(|_| "wave count overflow")? != number {
            return Err(format!("nonconsecutive wave number: wave{number}"));
        }
        let placement = match wave.placement {
            PlacementWire::Fixed { slots } => {
                let mut fixed = Vec::new();
                for (key, entry) in slots {
                    let slot = u8::try_from(crate::serialization::json::canonical_u32(&key)?)
                        .map_err(|_| "invalid formation slot")?;
                    fixed.push(FixedEnemy {
                        enemy: enemy(entry.id, entry.drop, entry.bosstype, &enemies, items)?,
                        slot,
                        multi: entry.multi,
                    });
                }
                Placement::Fixed(fixed)
            }
            PlacementWire::Auto {
                min_count,
                max_count,
                candidates,
            } => Placement::Auto {
                min_count,
                max_count,
                candidates: candidates
                    .into_iter()
                    .map(|e| enemy(e.id, e.drop, e.bosstype, &enemies, items))
                    .collect::<Result<_, _>>()?,
            },
        };
        placement.validate().map_err(|e| e.to_string())?;
        let is_chest = |enemy: &Enemy| enemy_status[&enemy.id.to_string()].objecttype != 0;
        let invalid_chests = match &placement {
            Placement::Fixed(enemies) => {
                enemies
                    .iter()
                    .filter(|entry| is_chest(&entry.enemy))
                    .count()
                    > 1
            }
            Placement::Auto {
                max_count,
                candidates,
                ..
            } => *max_count > 1 && candidates.iter().any(is_chest),
        };
        if invalid_chests {
            return Err(format!(
                "wave{number}: more than one treasure chest can be placed"
            ));
        }
        result.push(placement);
    }
    Ok(Definition {
        clear_rewards,
        enemy_status,
        waves: result,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Selection,
    SavingWave,
    Battle,
    WaveTransition,
    Failed,
    Finalizing,
    Reward,
    Acknowledging,
}

pub(crate) enum SettledWaveOutcome {
    Continue,
    NextWave,
    Clear,
    Defeat,
}

pub(crate) fn settled_wave_outcome(
    allies_alive: bool,
    normal_enemies_alive: bool,
    final_wave: bool,
) -> SettledWaveOutcome {
    match (allies_alive, normal_enemies_alive, final_wave) {
        (_, false, true) => SettledWaveOutcome::Clear,
        (true, false, false) => SettledWaveOutcome::NextWave,
        (true, true, _) => SettledWaveOutcome::Continue,
        (false, _, _) => SettledWaveOutcome::Defeat,
    }
}

#[derive(Clone, Debug)]
pub struct Controller {
    phase: Phase,
    wave: u32,
    wave_count: u32,
    foreground: bool,
}
impl Default for Controller {
    fn default() -> Self {
        Self {
            phase: Phase::Selection,
            wave: 0,
            wave_count: 0,
            foreground: true,
        }
    }
}
impl Controller {
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn accepts_battle_input(&self) -> bool {
        self.foreground && self.phase == Phase::Battle
    }
    pub fn can_leave(&self) -> bool {
        self.phase == Phase::Selection
    }
    pub fn foreground(&mut self, visible: bool) {
        self.foreground = visible;
    }
    pub fn begin(&mut self, wave: u32, count: u32) -> Result<(), String> {
        if !matches!(self.phase, Phase::Selection | Phase::Failed) || wave == 0 || wave > count {
            return Err("invalid quest start".into());
        }
        self.wave = wave;
        self.wave_count = count;
        self.phase = Phase::SavingWave;
        Ok(())
    }
    pub fn checkpoint_committed(&mut self) -> Result<(), String> {
        self.require(Phase::SavingWave)?;
        self.phase = Phase::Battle;
        Ok(())
    }
    pub fn outcome(&mut self, allies_alive: bool, enemies_alive: bool) -> Result<(), String> {
        self.require(Phase::Battle)?;
        self.phase =
            match settled_wave_outcome(allies_alive, enemies_alive, self.wave == self.wave_count) {
                SettledWaveOutcome::Continue => Phase::Battle,
                SettledWaveOutcome::NextWave => Phase::WaveTransition,
                SettledWaveOutcome::Clear => Phase::Finalizing,
                SettledWaveOutcome::Defeat => Phase::Failed,
            };
        Ok(())
    }
    pub fn next_wave_prepared(&mut self) -> Result<(), String> {
        self.require(Phase::WaveTransition)?;
        self.wave = self.wave.checked_add(1).ok_or("wave overflow")?;
        self.phase = Phase::SavingWave;
        Ok(())
    }
    pub fn result_committed(&mut self) -> Result<(), String> {
        self.require(Phase::Finalizing)?;
        self.phase = Phase::Reward;
        Ok(())
    }
    pub fn reward_totals(
        &self,
        base_gold: u64,
        gold_effect_levels: &[u8],
        members: &[reward_totals::RewardMember],
    ) -> Result<reward_totals::RewardTotals, String> {
        self.require(Phase::Finalizing)?;
        reward_totals::calculate(base_gold, gold_effect_levels, members)
    }
    pub fn finalize_rewards(
        &self,
        definition: &Definition,
        plan: &runtime::placement::Plan,
        drops: &runtime::drops::Drops,
        fixed: &[reward_totals::RewardLine],
        party: &party::Snapshot,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<reward_totals::FinalizedRewards, String> {
        self.require(Phase::Finalizing)?;
        if plan.waves.len() != self.wave_count as usize
            || definition.waves.len() != plan.waves.len()
        {
            return Err("Quest reward wave plan mismatch".into());
        }
        let enemy_gold =
            reward_totals::enemy_gold(&plan.waves, &definition.enemy_status, drops.evaluated())?;
        let drop_lines = drops
            .results()
            .iter()
            .map(|drop| reward_totals::RewardLine {
                item_id: drop.item_id,
                count: drop.count,
            });
        let (gold_effect_levels, members) = reward_capacity::equipped_rewards(party, sources)?;
        reward_totals::finalize_lines(
            enemy_gold,
            fixed.iter().copied(),
            drop_lines,
            &gold_effect_levels,
            &members,
        )
    }
    pub fn reward_committed(&mut self) -> Result<(), String> {
        self.require(Phase::Reward)?;
        self.phase = Phase::Acknowledging;
        Ok(())
    }
    pub fn receipt_acknowledged(&mut self) -> Result<(), String> {
        self.require(Phase::Acknowledging)?;
        self.phase = Phase::Selection;
        Ok(())
    }
    pub fn failure_checkpoint_deleted(&mut self) -> Result<(), String> {
        self.require(Phase::Failed)?;
        self.phase = Phase::Selection;
        Ok(())
    }
    fn require(&self, phase: Phase) -> Result<(), String> {
        if self.phase == phase {
            Ok(())
        } else {
            Err("invalid quest lifecycle transition".into())
        }
    }
}

pub mod categories;
pub mod character_display;
pub mod character_growth;
pub mod checkpoint;
pub mod data;
pub mod deletion;
pub mod enemy_display;
pub(crate) mod gacha_storage;
#[cfg(target_arch = "wasm32")]
pub(crate) use gacha_storage::error_code as gacha_error_code;
mod metadata;
pub mod operation_session;
pub mod party;
pub mod party_equipment;
pub mod party_storage;
pub mod placement;
pub mod progress;
pub mod reward_capacity;
pub mod reward_totals;
pub mod start_settings;
pub mod storage;
pub use game_logic::quest as runtime;
