use super::combatant_state::{CombatantState, SpecialCode};
use crate::assets::game_assets::Sources;
use crate::quest::data::SkillMapping;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
pub(super) struct SavedStats {
    pub(super) quest_id: u32,
    pub(super) ally_states: Vec<Ally>,
    pub(super) enemy_states: Vec<Enemy>,
}

#[derive(Deserialize)]
pub(super) struct Ally {
    pub(super) character_id: u32,
    pub(super) formation_slot_id: u8,
    pub(super) state: CombatantState,
}

impl Ally {
    pub(super) fn member<'a>(
        &self,
        party: &'a crate::quest::party::Snapshot,
    ) -> Result<&'a crate::quest::party::Member, &'static str> {
        party
            .members
            .iter()
            .find(|member| {
                member.character_id == self.character_id
                    && member.position_no == self.formation_slot_id
            })
            .ok_or("Missing saved Quest member for CharacterID and formation position")
    }
}

#[derive(Deserialize)]
pub(super) struct Enemy {
    pub(super) enemy_id: u32,
    pub(super) state: CombatantState,
}

pub fn validate_saved_stats(snapshot: &Value, sources: &Sources) -> Result<(), String> {
    validated_saved_stats(snapshot, sources).map(|_| ())
}

pub(super) fn validated_saved_stats(
    snapshot: &Value,
    sources: &Sources,
) -> Result<SavedStats, String> {
    if snapshot.get("quest_helper").is_some() {
        return Err(super::HELPER_FIXED_STATS_UNAVAILABLE.into());
    }
    let mut stats = SavedStats::deserialize(snapshot).map_err(|error| error.to_string())?;
    let party = crate::quest::party::Snapshot::deserialize(&snapshot["party_snapshot"])
        .map_err(|error| error.to_string())?;
    for ally in &mut stats.ally_states {
        let member = ally.member(&party)?;
        let source = sources
            .characters
            .get(&ally.character_id)
            .ok_or("Unknown saved Quest Character")?;
        let mapping = source.loadout.quest_mapping()?;
        let power = if ally.state.skill_special_effects.is_empty()
            && ally.state.skill_next_attack_damage.is_empty()
        {
            1.0
        } else {
            let formation_id = u32::deserialize(&snapshot["party_snapshot"]["formation_id"])
                .map_err(|error| error.to_string())?;
            sources
                .formations
                .get(&formation_id)
                .ok_or("Unknown saved Quest Formation")?
                .quest_correction(ally.formation_slot_id, source.attribute)
                .and_then(|correction| correction.skill_effect_value(1.0))
                .map_err(|error| error.to_string())?
        };
        validate_combatant(
            &mut ally.state,
            &mapping,
            sources,
            format_args!("Character {}", ally.character_id),
            "master",
            power,
            || member.battle_stats(sources),
        )?;
    }
    let enemies = sources
        .quest_enemies
        .get(&stats.quest_id)
        .ok_or("Saved Quest enemy definitions are unavailable")?;
    for enemy in &mut stats.enemy_states {
        let source = enemies
            .get(&enemy.enemy_id.to_string())
            .ok_or("Unknown saved Quest EnemyID")?;
        let skills = source.skill_mapping();
        validate_combatant(
            &mut enemy.state,
            &skills,
            sources,
            format_args!("enemy {}", enemy.enemy_id),
            "definition",
            1.0,
            || source.battle_stats(enemy.enemy_id),
        )?;
    }
    Ok(stats)
}

fn validate_combatant(
    state: &mut CombatantState,
    skills: &SkillMapping,
    sources: &Sources,
    actor: std::fmt::Arguments<'_>,
    speed_source: &str,
    power: f32,
    battle_stats: impl FnOnce() -> Result<game_logic::model::PartyCharacterStatus, String>,
) -> Result<(), String> {
    state.validate_sources(skills, sources)?;
    if state.skill_gauge > skills.gauge_limit() {
        return Err(format!("Saved Quest {actor} exceeds its Skill gauge limit"));
    }
    let stats = battle_stats()?;
    if u32::from(state.speed_base) != stats.speed as u32 {
        return Err(format!(
            "Saved Quest {actor} base speed does not match its {speed_source}"
        ));
    }
    if state.hp.value() == 0.0 && !state.skill_special_effects.is_empty() {
        return Err(format!("Saved Quest {actor} has special Skills after KO"));
    }
    for effect in &state.skill_special_effects {
        let values = sources
            .skills
            .get(&effect.source_skill_id)
            .ok_or("Unknown saved special Skill")?
            .battle_values()?;
        match effect.code {
            SpecialCode::MaxHp => {
                state.special_values.max_hp_bonus =
                    values.main_value.ok_or("Missing max HP Skill value")? * power
            }
            SpecialCode::NormalAttackDamage => {
                state.special_values.attack_bonus = values
                    .main_value
                    .ok_or("Missing normal attack Skill value")?
                    * power
            }
            _ => {}
        }
    }
    for effect in &state.skill_next_attack_damage {
        let values = sources
            .skills
            .get(&effect.source_skill_id)
            .ok_or("Unknown saved next-attack Skill")?
            .battle_values()?;
        let bonus = values.main_value.ok_or("Missing next-attack Skill value")?;
        // Saved multiplier = 1 + (authored bonus × frozen Formation power).
        if effect.damage_multiplier.value().to_bits() != (1.0 + bonus * power).to_bits() {
            return Err(
                "Saved Quest next-attack multiplier does not match its source and Formation".into(),
            );
        }
    }
    let maximum_hp = stats.max_hp * (1.0 + state.special_values.max_hp_bonus);
    if !maximum_hp.is_finite() || !(0.0..=maximum_hp).contains(&state.hp.value()) {
        return Err(format!("Saved Quest {actor} HP exceeds its valid range"));
    }
    Ok(())
}
