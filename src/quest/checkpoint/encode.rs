use super::{PlacedCombatant, RestoredWave, valid_sha256};
use crate::quest::{
    data::{F32Bits, U64Decimal},
    runtime::Panel,
};
use serde_json::{Value, json};

fn combatant(placed: &PlacedCombatant, ally: bool) -> Result<Value, String> {
    let battle = &placed.battle;
    let actor = &battle.actor;
    let timing = &battle.timing;
    let corrections = &actor.buff_debuff_effect;
    let skill = |state: &game_logic::model::SkillBattleState| json!({"skill_id":state.skill_id,"activation_count":state.activation_count});
    let mut record = json!({
        "character_instance_id":placed.instance_id,
        "formation_slot_id":placed.formation_slot,
        "state":{
            "hp":F32Bits::new(actor.hp.current_hp)?,
            "individual_turn_count":battle.individual_turn_count,
            "remaining_wait_seconds":F32Bits::new(timing.remaining)?,
            "remaining_wait_max_seconds":F32Bits::new(timing.maximum)?,
            "speed_base":timing.speed_base,"speed_current":timing.speed_current,
            "order_score":F32Bits::new(timing.score)?,"act_time_enabled":timing.enabled,
            "skill_gauge":battle.skill_gauge,"buff_debuff_state":actor.buff_debuff_state as u32,
            "buff_debuff_effect":{
                "attack_buff":F32Bits::new(corrections.attack_buff)?,
                "attack_debuff":F32Bits::new(corrections.attack_debuff)?,
                "defense_buff":F32Bits::new(corrections.defense_buff)?,
                "defense_debuff":F32Bits::new(corrections.defense_debuff)?
            },
            "status_abnormalities":actor.status_abnormalities.iter().map(|status| json!({
                "status_id":status.status_id as u32,"elapsed_turns":status.elapsed_turns,
                "poison_cycle_turns":status.poison_cycle_turns,
                "poison_strength_permille":status.poison_strength_permille
            })).collect::<Vec<_>>(),
            "skill_state":skill(&actor.skill_state),"uf_skill_state":actor.uf_skill_state.as_ref().map_or_else(
                || json!({"skill_id":0,"activation_count":0}), skill
            ),
            "ability_states":actor.ability_states.iter().map(|ability| json!({
                "ability_id":ability.ability_id,"activation_count":ability.activation_count,
                "activated_this_turn":ability.activated_this_turn,"ally_ko_stack_count":ability.ally_ko_stack_count
            })).collect::<Vec<_>>(),
            "skill_temporary_effects":battle.temporary_skills,
            "skill_reaction_used_effects":battle.skill_reaction_used_effects.iter().map(|effect| *effect as u32).collect::<Vec<_>>(),
            "skill_next_attack_damage":battle.next_normal_attack,
            "skill_special_effects":battle.special_skills
        }
    });
    if ally {
        record["character_id"] = json!(actor.id);
    } else {
        record["enemy_id"] = json!(actor.id);
        record["occupied_slots"] = json!(placed.occupied_slots);
    }
    Ok(record)
}

impl RestoredWave {
    pub fn matches_committed_checkpoint(&self, checkpoint: &str) -> Result<(), String> {
        let saved: Value = crate::serialization::json::parse(checkpoint)?;
        if self.awaiting_wave_checkpoint || saved != self.checkpoint_basis {
            return Err("保存済みのWaveが戦闘開始時のチェックポイントと一致しません。".into());
        }
        Ok(())
    }

    /// Call with committed bytes read back from local storage.
    pub fn confirm_next_checkpoint(
        &mut self,
        wave_digest: &str,
        committed: &str,
    ) -> Result<(), String> {
        if self.encode_next_checkpoint(wave_digest)? != committed {
            return Err("Committed Quest checkpoint does not match the prepared Wave".into());
        }
        self.checkpoint_basis = crate::serialization::json::parse(committed)?;
        self.awaiting_wave_checkpoint = false;
        Ok(())
    }

    /// Builds the pending Wave-start snapshot. The digest is from the raw Wave object bytes.
    pub fn encode_next_checkpoint(&self, wave_digest: &str) -> Result<String, String> {
        if !self.awaiting_wave_checkpoint || !valid_sha256(wave_digest) {
            return Err(
                "Quest Wave checkpoint is unavailable or its fingerprint is invalid".into(),
            );
        }
        let mut snapshot = self.checkpoint_basis.clone();
        snapshot["last_ally_attacker_character_id"] = json!(self.last_ally_attacker);
        snapshot["resume_wave_index"] = json!(self.wave_index);
        snapshot["wave_definition_fingerprint_sha256"] = json!(wave_digest);
        snapshot["prng_state"] = json!(U64Decimal(self.controls.random.state()));
        snapshot["quest_auto_mode"] = json!(self.controls.auto_mode);
        snapshot["quest_speed_multiplier"] = json!(self.controls.speed_multiplier);
        snapshot["play_time_enabled"] = json!(self.controls.play_time_enabled);
        snapshot["enemy_registration_remaining_seconds"] =
            json!(F32Bits::new(self.queues.enemy_registration_remaining())?);
        snapshot["panel_slots"] = json!(
            self.queues
                .panels()
                .iter()
                .enumerate()
                .map(|(index, panel)| {
                    let effect = match panel {
                        Panel::None => "",
                        Panel::SkillGaugeUp => "skill_gauge_up",
                        Panel::DamageOneAndHalf => "normal_attack_damage_1_5",
                        Panel::DamageDouble => "normal_attack_damage_2_0",
                    };
                    json!({"index":index,"effect":effect})
                })
                .collect::<Vec<_>>()
        );
        snapshot["ally_states"] = json!(
            self.roster
                .allies
                .iter()
                .map(|actor| combatant(actor, true))
                .collect::<Result<Vec<_>, _>>()?
        );
        snapshot["enemy_states"] = json!(
            self.roster
                .enemies
                .iter()
                .map(|actor| combatant(actor, false))
                .collect::<Result<Vec<_>, _>>()?
        );
        for (key, value) in serde_json::to_value(&self.drops)
            .map_err(|error| error.to_string())?
            .as_object()
            .ok_or("Quest reward ledger is invalid")?
        {
            snapshot[key] = value.clone();
        }
        super::validate_scheduling(&snapshot)?;
        super::validate_combatant_states(&snapshot)?;
        serde_json::to_string(&snapshot).map_err(|error| error.to_string())
    }
}
