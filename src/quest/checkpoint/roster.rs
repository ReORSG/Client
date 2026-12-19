use super::{
    RestoredCombatant, combatant_state::CombatantState, saved_stats::validated_saved_stats,
};
use crate::assets::game_assets::Sources;
use crate::quest::runtime::queue::Side;
use game_logic::model::{CharacterAttribute, CharacterBattle, HitPoints, PartyCharacterStatus};
use serde::Deserialize;
use serde_json::Value;

pub struct PlacedCombatant {
    pub instance_id: u32,
    pub formation_slot: u8,
    pub occupied_slots: Vec<u8>,
    pub battle: RestoredCombatant,
}

impl PlacedCombatant {
    pub(super) fn first_occupied_slot(&self) -> u8 {
        self.occupied_slots
            .iter()
            .copied()
            .min()
            .unwrap_or(self.formation_slot)
    }
}

pub struct RestoredRoster {
    pub allies: Vec<PlacedCombatant>,
    pub enemies: Vec<PlacedCombatant>,
}

pub(super) fn opposing_side(side: Side) -> Side {
    match side {
        Side::Ally => Side::Enemy,
        Side::Enemy => Side::Ally,
    }
}

impl RestoredRoster {
    pub(super) fn find(&self, side: Side, instance_id: u32) -> Option<&PlacedCombatant> {
        self.combatants(side)
            .iter()
            .find(|placed| placed.instance_id == instance_id)
    }

    pub(super) fn find_mut(
        &mut self,
        side: Side,
        instance_id: u32,
    ) -> Option<&mut PlacedCombatant> {
        self.combatants_mut(side)
            .iter_mut()
            .find(|placed| placed.instance_id == instance_id)
    }

    pub(super) fn combatants(&self, side: Side) -> &[PlacedCombatant] {
        self.sides(side).0
    }

    pub(super) fn combatants_mut(&mut self, side: Side) -> &mut [PlacedCombatant] {
        self.sides_mut(side).0
    }

    pub(super) fn sides(&self, side: Side) -> (&[PlacedCombatant], &[PlacedCombatant]) {
        match side {
            Side::Ally => (&self.allies, &self.enemies),
            Side::Enemy => (&self.enemies, &self.allies),
        }
    }

    pub(super) fn sides_mut(
        &mut self,
        side: Side,
    ) -> (&mut [PlacedCombatant], &mut [PlacedCombatant]) {
        match side {
            Side::Ally => (&mut self.allies, &mut self.enemies),
            Side::Enemy => (&mut self.enemies, &mut self.allies),
        }
    }
}

struct SavedActor {
    placement: SavedPlacement,
    state: CombatantState,
}

#[derive(Deserialize)]
struct SavedPlacement {
    character_instance_id: u32,
    formation_slot_id: u8,
    occupied_slots: Option<Vec<u8>>,
}

impl SavedActor {
    fn restore(
        self,
        stats: PartyCharacterStatus,
        attribute: u8,
        bp: u16,
        owner_player_id: u64,
        ally: bool,
        wave: u32,
    ) -> Result<PlacedCombatant, String> {
        let actor = CharacterBattle {
            id: stats.id,
            attribute: CharacterAttribute::try_from(u32::from(attribute))
                .map_err(|error| error.to_string())?,
            hp: HitPoints {
                max_hp: stats.max_hp,
                current_hp: 0.0,
            },
            attack: stats.attack,
            defense: stats.defense,
            speed: stats.speed,
            bp,
            owner_player_id,
            ..CharacterBattle::default()
        };
        Ok(PlacedCombatant {
            instance_id: self.placement.character_instance_id,
            formation_slot: self.placement.formation_slot_id,
            occupied_slots: self
                .placement
                .occupied_slots
                .unwrap_or_else(|| vec![self.placement.formation_slot_id]),
            battle: self.state.restore(actor, ally, wave)?,
        })
    }
}

/// Assembles the saved roster after the caller verifies raw inputs and the Wave plan.
pub fn restore_roster(
    snapshot: &Value,
    sources: &Sources,
    ally_owner_id: u64,
    enemy_owner_id: u64,
) -> Result<RestoredRoster, String> {
    super::validate_saved_party(snapshot, sources)?;
    let party = crate::quest::party::Snapshot::deserialize(&snapshot["party_snapshot"])
        .map_err(|error| error.to_string())?;
    let saved = validated_saved_stats(snapshot, sources)?;
    let wave =
        u32::deserialize(&snapshot["resume_wave_index"]).map_err(|error| error.to_string())?;
    let enemy_sources = sources
        .quest_enemies
        .get(&saved.quest_id)
        .ok_or("Missing Quest enemy definitions")?;
    let allies = snapshot["ally_states"]
        .as_array()
        .ok_or("Missing saved allies")?
        .iter()
        .zip(saved.ally_states)
        .map(|(record, saved)| {
            let id = saved.character_id;
            let source = sources
                .characters
                .get(&id)
                .ok_or("Unknown saved Quest Character")?;
            let member = party
                .members
                .iter()
                .find(|member| member.character_id == id)
                .ok_or("Missing saved Quest member")?;
            let stats = member.battle_stats(sources)?;
            SavedActor {
                placement: SavedPlacement::deserialize(record)
                    .map_err(|error| error.to_string())?,
                state: saved.state,
            }
            .restore(
                stats,
                source.attribute,
                u16::from(source.bp),
                ally_owner_id,
                true,
                wave,
            )
        })
        .collect::<Result<_, String>>()?;
    let enemies = snapshot["enemy_states"]
        .as_array()
        .ok_or("Missing saved enemies")?
        .iter()
        .zip(saved.enemy_states)
        .map(|(record, saved)| {
            let id = saved.enemy_id;
            let source = enemy_sources
                .get(&id.to_string())
                .ok_or("Unknown saved Quest enemy")?;
            SavedActor {
                placement: SavedPlacement::deserialize(record)
                    .map_err(|error| error.to_string())?,
                state: saved.state,
            }
            .restore(
                source.battle_stats(id)?,
                source.attribute,
                0,
                enemy_owner_id,
                false,
                wave,
            )
        })
        .collect::<Result<_, String>>()?;
    Ok(RestoredRoster { allies, enemies })
}
