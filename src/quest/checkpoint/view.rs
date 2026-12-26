use super::{
    AutoMode, PlacedCombatant, RestoredWave, normal_hit::gauge_limit, wave_actions::can_act,
};
use crate::assets::game_assets::Sources;
use crate::quest::runtime::queue::Side;
use game_logic::Error;
use serde_json::{Value, json};

impl RestoredWave {
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn display_resource_ids(&self) -> Value {
        use std::collections::BTreeSet;

        let characters: BTreeSet<_> = self
            .roster
            .allies
            .iter()
            .map(|unit| unit.battle.actor.id)
            .collect();
        // Plans already contain the placement draws for all Waves. Reading identities
        // here leaves future enemy evaluation and the battle RNG untouched.
        let enemies: BTreeSet<_> = self
            .plans
            .iter()
            .flat_map(|plan| plan.enemies.iter())
            .map(|enemy| enemy.identity.enemy_id)
            .collect();
        json!({"characters":characters,"enemies":enemies})
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn quest_id(&self) -> u32 {
        self.quest_id
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn take_turn_heals(&mut self) -> Value {
        json!(std::mem::take(&mut self.turn_heals))
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn take_action_heal_display(&mut self) -> Value {
        let mut recipients = std::collections::BTreeSet::new();
        let mut display = Vec::new();
        for heal in std::mem::take(&mut self.action_heals) {
            let id = heal.target_instance_id;
            if !recipients.insert(id) {
                continue;
            }
            // Later HITs in the same action may already have changed the recipient's HP.
            if let Some(actor) = self
                .roster
                .allies
                .iter()
                .chain(&self.roster.enemies)
                .find(|actor| actor.instance_id == id)
                .filter(|actor| actor.battle.actor.hp.current_hp > 0.0)
            {
                display
                    .push(json!({"target_instance_id":id,"hp":actor.battle.actor.hp.current_hp}));
            }
        }
        json!(display)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn presentation_roster(&self) -> Value {
        let wave = self
            .plans
            .iter()
            .find(|plan| plan.wave_index == self.wave_index);
        let units = self.roster.allies.iter().map(|placed| (placed, true))
            .chain(self.roster.enemies.iter().map(|placed| (placed, false)))
            .map(|(placed, ally)| {
                let actor = &placed.battle.actor;
                let boss_type = wave.and_then(|plan| plan.enemies.iter()
                    .find(|entry| entry.identity.character_instance_id == placed.instance_id))
                    .map(|entry| entry.bosstype).unwrap_or(0);
                // Presentation weapon type = confirmed battle attribute + 1.
                let arms_type = actor.attribute as u8 + 1;
                json!({
                    "instance_id":placed.instance_id,"id":actor.id,"ally":ally,
                    "formation_slot":placed.formation_slot,"occupied_slots":placed.occupied_slots,
                    "boss_type":boss_type,"arms_type":arms_type,
                    "conditions":{
                        "hp":actor.hp.current_hp,"maxHp":actor.hp.max_hp,
                        "statuses":actor.status_abnormalities.iter().map(|state| state.status_id as u8).collect::<Vec<_>>(),
                        "incapacitated":actor.hp.current_hp == 0.0,"defenseWait":false,
                    }
                })
            }).collect::<Vec<_>>();
        json!(units)
    }

    fn normal_ready(&self, placed: &PlacedCombatant, occupied: bool) -> bool {
        let battle = &placed.battle;
        self.accepts_action_registration()
            && self.controls.play_time_enabled
            && !occupied
            && self.queues.normal().len() < crate::quest::runtime::queue::NORMAL_CAPACITY
            && battle.timing.enabled
            && battle.timing.remaining == 0.0
            && can_act(&battle.actor)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn battle_hud(&self, sources: &Sources) -> Value {
        let accepts_input = self.accepts_action_registration() && self.controls.play_time_enabled;
        let allies = self.roster.allies.iter().map(|placed| {
            let battle = &placed.battle;
            let occupied = self.queues.normal().iter().any(|&(id, _)| id == placed.instance_id);
            json!({
                "instance_id": placed.instance_id, "id": battle.actor.id,
                "hp":battle.actor.hp.current_hp, "max_hp":battle.actor.hp.max_hp,
                "critical_hp":crate::presentation::quest_hud::critical_hp(battle.actor.hp.current_hp, battle.actor.hp.max_hp),
                "normal_reserved":occupied,
                "wait_number":crate::presentation::quest_hud::wait_number(f64::from(battle.timing.remaining)),
                "remaining_wait_seconds":battle.timing.remaining,
                "remaining_wait_max_seconds":battle.timing.maximum,
                "normal_ready":self.normal_ready(placed, occupied),
                "skill_gauge":battle.skill_gauge, "skill_gauge_max":gauge_limit(&battle.actor),
                "skill_ready":accepts_input && self.preview_ally_skill(placed, sources).is_some(),
            })
        }).collect::<Vec<_>>();
        let enemies = self
            .roster
            .enemies
            .iter()
            .map(|placed| {
                let actor = &placed.battle.actor;
                json!({
                    "instance_id":placed.instance_id,"id":actor.id,
                    "hp":actor.hp.current_hp,"max_hp":actor.hp.max_hp,
                    "critical_hp":crate::presentation::quest_hud::critical_hp(actor.hp.current_hp, actor.hp.max_hp),
                    "wait_number":crate::presentation::quest_hud::wait_number(f64::from(placed.battle.timing.remaining)),
                    "retired":self.is_retired(placed.instance_id),
                    "remaining_wait_seconds":placed.battle.timing.remaining,
                    "remaining_wait_max_seconds":placed.battle.timing.maximum,
                    "statuses":actor.status_abnormalities.iter()
                        .map(|status| status.status_id as u8).collect::<Vec<_>>(),
                })
            })
            .collect::<Vec<_>>();
        let boss = self
            .plans
            .iter()
            .find(|plan| plan.wave_index == self.wave_index)
            .and_then(|plan| plan.enemies.iter().find(|enemy| enemy.bosstype != 0))
            .and_then(|enemy| {
                self.roster
                    .find(Side::Enemy, enemy.identity.character_instance_id)
            })
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .map(|placed| {
                let actor = &placed.battle.actor;
                json!({
                    "instance_id":placed.instance_id,"id":actor.id,
                    "hp":actor.hp.current_hp,"max_hp":actor.hp.max_hp,
                    "attribute":actor.attribute as u8,
                })
            });
        json!({
            "wave_index": self.wave_index,
            "wave_count": self.plans.len(),
            "ally_hit_combo": self.combo.value(),
            "drop_count": self.drops.drop_slot_count,
            "auto_mode": self.controls.auto_mode,
            "speed_multiplier": self.controls.speed_multiplier,
            "accepts_input": accepts_input,
            "allies": allies,
            "enemies": enemies,
            "boss": boss,
            "panels":self.queues.panels().iter().enumerate().map(|(index, panel)| {
                let actor = self.queues.normal().get(index).and_then(|&(instance, side)| {
                    self.roster.find(side, instance)
                        .map(|actor| json!({"id":actor.battle.actor.id,"ally":side == Side::Ally}))
                });
                json!({"type":panel.tray_type(),"actor":actor})
            }).collect::<Vec<_>>(),
            "skill_queue":self.queues.skills().iter()
                .filter_map(|instance| self.reserved_skills.get(&instance.instance_id)).collect::<Vec<_>>(),
        })
    }

    pub fn battle_view(&self) -> Value {
        self.battle_view_with_sources(None)
    }

    pub(crate) fn battle_view_with_sources(&self, sources: Option<&Sources>) -> Value {
        let accepts_input = self.accepts_action_registration() && self.controls.play_time_enabled;
        let combatant = |placed: &PlacedCombatant, side: Side| {
            let battle = &placed.battle;
            let actor = &battle.actor;
            let occupied = self
                .queues
                .normal()
                .iter()
                .any(|&(id, _)| id == placed.instance_id);
            let ready = self.normal_ready(placed, occupied);
            json!({
                "instance_id":placed.instance_id,"id":actor.id,"formation_slot":placed.formation_slot,
                "occupied_slots":placed.occupied_slots,"hp":actor.hp.current_hp,"max_hp":actor.hp.max_hp,
                "remaining_wait_seconds":battle.timing.remaining,"remaining_wait_max_seconds":battle.timing.maximum,
                "skill_gauge":battle.skill_gauge,"normal_ready":ready,"normal_reserved":occupied,
                "skill_gauge_max":gauge_limit(actor),
                "skill_ready":if accepts_input && side == Side::Ally {
                    sources.and_then(|sources| self.preview_ally_skill(placed, sources))
                } else { None },
                "skill_reserved":self.reserved_skills.contains_key(&placed.instance_id),
                "status_mask":actor.status_abnormalities.iter()
                    .filter_map(|status| crate::quest::runtime::status::reference_mask(status.status_id))
                    .fold(0, |mask, flag| mask | flag),
                "buff_debuff_state":actor.buff_debuff_state as u32,
            })
        };
        let actions: Vec<_> = self
            .queues
            .normal()
            .iter()
            .map(|&(id, side)| json!({"instance_id":id,"ally":side == Side::Ally}))
            .collect();
        json!({
            "quest_run_id":self.checkpoint_basis["quest_run_id"],
            "wave_index": self.wave_index, "wave_count":self.plans.len(),
            "current_turn":self.current_turn,
            "ally_hit_combo":self.combo.value(),
            "turn_heals":self.turn_heals,
            "action_heals":self.action_heals,
            "auto_mode":self.controls.auto_mode,"speed_multiplier":self.controls.speed_multiplier,
            "accepts_input":accepts_input,"awaiting_checkpoint":self.awaiting_checkpoint(),
            "active_normal_instance_id":self.active_normal.as_ref().map(|active| active.instance_id),
            "turn_reactions_pending":!self.pending_turn_reactions.is_empty(),
            "allies":self.roster.allies.iter().map(|actor| combatant(actor, Side::Ally)).collect::<Vec<_>>(),
            "enemies":self.roster.enemies.iter().map(|actor| combatant(actor, Side::Enemy)).collect::<Vec<_>>(),
            "skill_actions":self.queues.skills().iter().filter_map(|id|
                self.reserved_skills.get(&id.instance_id)).collect::<Vec<_>>(),
            "normal_actions":actions,"panels":self.queues.panels().map(|panel| panel.tray_type()),
        })
    }

    pub fn set_battle_speed(&mut self, speed: u8) -> Result<(), Error> {
        if !self.accepts_action_registration() || !matches!(speed, 1 | 2 | 4) {
            return Err(Error::InvalidValue("Quest battle speed"));
        }
        self.controls.speed_multiplier = speed;
        Ok(())
    }

    pub fn set_battle_auto(&mut self, enabled: bool) -> Result<(), Error> {
        if !self.accepts_action_registration() {
            return Err(Error::InvalidValue("Quest battle auto mode"));
        }
        self.controls.auto_mode = if enabled {
            AutoMode::Auto
        } else {
            AutoMode::Manual
        };
        Ok(())
    }
}
