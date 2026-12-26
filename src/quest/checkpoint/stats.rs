use super::{PlacedCombatant, RestoredWave};
use crate::assets::{formation_source::Formation, game_assets::Sources};
use crate::quest::runtime::queue::Side;
use game_logic::formation::Correction;

pub(super) fn formation_and_buff_stats(
    placed: &PlacedCombatant,
    formation: Option<&Formation>,
) -> Result<(Correction, f32, f32), String> {
    let actor = &placed.battle.actor;
    let correction = match formation {
        Some(formation) => {
            formation
                .quest_correction(placed.formation_slot, actor.attribute as u8)?
                .formation
        }
        None => Correction::default(),
    };
    let buff = &actor.buff_debuff_effect;
    // Stat = base × (1 + Formation) × (1 + clamp(buff − debuff, −1, 3)).
    let attack = actor.attack
        * (1.0 + correction.attack)
        * (1.0 + (buff.attack_buff - buff.attack_debuff).clamp(-1.0, 3.0));
    let defense = actor.defense
        * (1.0 + correction.defense)
        * (1.0 + (buff.defense_buff - buff.defense_debuff).clamp(-1.0, 3.0));
    Ok((correction, attack, defense))
}

impl RestoredWave {
    /// Reads the current Formation, buff and KO-adjusted stats before hit-specific effects.
    pub fn effective_stats(
        &self,
        instance_id: u32,
        side: Side,
        sources: &Sources,
    ) -> Result<(f32, f32), String> {
        let formation = match side {
            Side::Ally => {
                let formation_id = self.checkpoint_basis["party_snapshot"]["formation_id"]
                    .as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .ok_or("Invalid Quest Formation ID")?;
                Some(
                    sources
                        .formations
                        .get(&formation_id)
                        .ok_or("Missing Quest Formation")?,
                )
            }
            Side::Enemy => None,
        };
        let actor = self
            .roster
            .find(side, instance_id)
            .ok_or("Missing Quest combatant")?;
        let (_, attack, defense) = formation_and_buff_stats(actor, formation)?;
        let (attack_ko, defense_ko) = super::ko_ability::correction(actor, &self.ko_abilities);
        // Effective stat = max(Formation and buff-adjusted stat × (1 + KO correction), 0).
        Ok((
            (attack * (1.0 + attack_ko)).max(0.0),
            (defense * (1.0 + defense_ko)).max(0.0),
        ))
    }
}
