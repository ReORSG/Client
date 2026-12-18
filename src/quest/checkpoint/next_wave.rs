use super::{PlacedCombatant, RestoredCombatant, RestoredWave, WaveEndDecision, WavePlan};
use crate::{
    assets::game_assets::Sources,
    quest::runtime::{order, queue::Queues},
};
use game_logic::{
    Error,
    model::{CharacterAttribute, CharacterBattle, HitPoints},
};

impl RestoredWave {
    /// Stages the next Wave after its predecessor's clear presentation and retirement.
    pub fn prepare_next_wave(&mut self, sources: &Sources) -> Result<(), Error> {
        if self.ending.outcome != Some(WaveEndDecision::NextWave) || !self.ending.retirement_done {
            return Err(Error::InvalidValue("Quest Wave transition is not ready"));
        }
        let wave = self
            .wave_index
            .checked_add(1)
            .ok_or(Error::ArithmeticOverflow)?;
        let plan = self
            .plans
            .get(self.wave_index as usize)
            .ok_or(Error::InvalidFormation)?;
        let definitions = sources
            .quest_enemies
            .get(&self.quest_id)
            .ok_or(Error::InvalidFormation)?;
        let enemy_owner = self
            .roster
            .enemies
            .first()
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor
            .owner_player_id;
        let mut enemies = build_wave_enemies(plan, definitions, enemy_owner)?;
        let mut random = self.controls.random.clone();
        let mut timing: Vec<_> = enemies
            .iter_mut()
            .filter(|enemy| enemy.battle.actor.hp.current_hp > 0.0)
            .map(|enemy| order::InitialActor {
                timing: &mut enemy.battle.timing,
                attack: enemy.battle.actor.attack,
                defense: enemy.battle.actor.defense,
                base_attack: enemy.battle.actor.attack,
            })
            .collect();
        order::initialize(&mut timing, true, &mut random)?;
        let mut drops = self.drops.clone();
        super::drop_runtime::evaluate_initial_knockouts(
            &mut drops,
            &self.plans,
            wave,
            &enemies,
            &mut random,
        )?;
        for ally in &mut self.roster.allies {
            if self.ending.resume_timing.contains(&ally.instance_id)
                && super::wave_actions::can_act(&ally.battle.actor)
            {
                ally.battle.timing.enabled = true;
            }
        }
        self.wave_index = wave;
        self.current_turn = 0;
        self.turn_heals.clear();
        self.action_heals.clear();
        self.roster.enemies = enemies;
        self.controls.random = random;
        self.drops = drops;
        self.queues = Queues::new(self.controls.panels);
        self.sync_registration_timer()?;
        self.ending = Default::default();
        self.combo.next_wave();
        self.awaiting_wave_checkpoint = true;
        Ok(())
    }
}

pub(super) fn build_wave_enemies(
    plan: &WavePlan,
    definitions: &std::collections::BTreeMap<String, crate::quest::data::EnemyData>,
    enemy_owner: u64,
) -> Result<Vec<PlacedCombatant>, Error> {
    let mut enemies = Vec::new();
    for planned in &plan.enemies {
        let identity = &planned.identity;
        let source = definitions
            .get(&identity.enemy_id.to_string())
            .ok_or(Error::InvalidFormation)?;
        let stats = source
            .battle_stats(identity.enemy_id)
            .map_err(|_| Error::InvalidValue("Quest enemy stats"))?;
        let (skill_state, uf_skill_state) = source.skill_mapping().initial_battle_slots();
        enemies.push(PlacedCombatant {
            instance_id: identity.character_instance_id,
            formation_slot: identity.formation_slot_id,
            occupied_slots: identity.occupied_slots.clone(),
            battle: RestoredCombatant::new_battle(
                CharacterBattle {
                    id: stats.id,
                    attribute: CharacterAttribute::try_from(u32::from(source.attribute))?,
                    hp: HitPoints {
                        max_hp: stats.max_hp,
                        current_hp: stats.max_hp,
                    },
                    attack: stats.attack,
                    defense: stats.defense,
                    speed: stats.speed,
                    skill_state,
                    uf_skill_state,
                    owner_player_id: enemy_owner,
                    ..Default::default()
                },
                source.speed,
            )?,
        });
    }
    enemies.sort_by_key(|enemy| enemy.formation_slot);
    Ok(enemies)
}
