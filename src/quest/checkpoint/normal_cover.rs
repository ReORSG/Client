use super::{NormalAction, RestoredWave};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, formation::Position, pseudorandom::shuffle};

#[derive(Clone, Copy, Default)]
pub(super) enum Cover {
    #[default]
    Unchecked,
    Resolved(Option<u32>),
}

#[derive(Clone, serde::Serialize)]
pub struct NormalTargets {
    cover_instance_id: Option<u32>,
    pub(super) targets: Vec<NormalTarget>,
}

#[derive(Clone, serde::Serialize)]
pub(super) struct NormalTarget {
    formation_slot: u8,
    pub(super) original_target_instance: u32,
    target_instance: u32,
    gx: u8,
    gy: u8,
    side_flag: bool,
}

impl RestoredWave {
    pub fn prepare_normal_targets(
        &mut self,
        action: &NormalAction,
        origin: Option<Position>,
        sources: &Sources,
    ) -> Result<NormalTargets, Error> {
        let active = self
            .active_normal
            .as_ref()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if let Some(targets) = &active.targets {
            return Ok(targets.clone());
        }
        let origin = match origin {
            Some(origin) => Some(origin),
            None => match self.normal_taunt_origin(action, sources)? {
                Some(origin) => Some(origin),
                None => self.normal_priority_origin(action, sources)?,
            },
        };
        let mut cells = self.normal_target_cells(action, origin)?;
        let cover_instance_id = self.resolve_normal_cover(action, &cells, sources)?;
        let modifiers = self.resolve_normal_action_modifiers(action, sources)?;
        if cover_instance_id.is_some() {
            let mut seen = std::collections::BTreeSet::new();
            cells.retain(|&(_, instance)| seen.insert(instance));
        }
        let targets = NormalTargets {
            cover_instance_id,
            targets: cells
                .into_iter()
                .map(|(formation_slot, instance)| {
                    let cell = Position::new(formation_slot)?;
                    let (gx, gy) = crate::presentation::geometry::formation_grid(cell);
                    Ok(NormalTarget {
                        formation_slot,
                        original_target_instance: instance,
                        target_instance: cover_instance_id.unwrap_or(instance),
                        gx,
                        gy,
                        side_flag: action.side == Side::Enemy,
                    })
                })
                .collect::<Result<_, Error>>()?,
        };
        if let Some(active) = &mut self.active_normal {
            active.targets = Some(targets.clone());
            active.modifiers = modifiers;
        }
        Ok(targets)
    }

    pub(super) fn finalize_cover_knockout(
        &mut self,
        attacker_side: Side,
    ) -> Result<Option<u32>, Error> {
        let Some(active) = &self.active_normal else {
            return Ok(None);
        };
        let Cover::Resolved(Some(holder)) = active.cover else {
            return Ok(None);
        };
        if !active.cover_knocked_out {
            return Ok(None);
        }
        let side = super::roster::opposing_side(attacker_side);
        let mut random = self.controls.random.clone();
        if side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                self.wave_index,
                holder,
                &mut random,
            )?;
        }
        super::wave_actions::clear_incapacitated_actions(
            &mut self.queues,
            &mut self.reserved_skills,
            &mut self.controls.panels,
            holder,
            &mut random,
        )?;
        self.controls.random = random;
        self.record_ally_ko(holder, side);
        self.evaluate_knockout_abilities(holder, side);
        if let Some(active) = &mut self.active_normal {
            active.cover_knocked_out = false;
        }
        let target = self
            .roster
            .find(side, holder)
            .ok_or(Error::InvalidFormation)?;
        Ok((target.battle.actor.hp.current_hp == 0.0).then_some(holder))
    }

    /// Resolves Cover once from the normal attack's selected cells, in Formation candidate order.
    pub fn resolve_normal_cover(
        &mut self,
        action: &NormalAction,
        targets: &[(u8, u32)],
        sources: &Sources,
    ) -> Result<Option<u32>, Error> {
        let active = self
            .active_normal
            .as_mut()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if let Cover::Resolved(cover) = active.cover {
            return Ok(cover);
        }
        let defenders = self
            .roster
            .combatants_mut(super::roster::opposing_side(action.side));
        let mut endangered = Vec::new();
        for &(cell, instance_id) in targets {
            let target = defenders
                .iter()
                .find(|placed| {
                    placed.instance_id == instance_id && placed.occupied_slots.contains(&cell)
                })
                .ok_or(Error::InvalidFormation)?;
            let hp = &target.battle.actor.hp;
            // Pinch threshold: current HP × 4 <= maximum HP, for a living target.
            if hp.current_hp > 0.0
                && hp.current_hp * 4.0 <= hp.max_hp
                && !endangered.contains(&instance_id)
            {
                endangered.push(instance_id);
            }
        }
        let mut candidates = Vec::new();
        for (index, holder) in defenders.iter().enumerate() {
            if holder.battle.actor.hp.current_hp <= 0.0
                || !targets.iter().any(|&(_, id)| id == holder.instance_id)
            {
                continue;
            }
            if let Some((slot, source)) = holder
                .battle
                .actor
                .ability_states
                .iter()
                .enumerate()
                .find_map(|(slot, state)| {
                    let source = sources.abilities.get(&state.ability_id)?;
                    (match (source.effect.as_str(), source.condition.as_str()) {
                        ("SELF_TAKE_ALL_DAMAGE", "ON_INCOMING_DAMAGE") => true,
                        ("COVER_FRIEND", "ON_FRIEND_PINCH") => {
                            endangered.iter().any(|&id| id != holder.instance_id)
                        }
                        _ => false,
                    } && !state.activated_this_turn
                        && state.activation_count < u32::MAX)
                        .then_some((slot, source))
                })
            {
                candidates.push((index, slot, source));
            }
        }
        candidates.sort_by_key(|&(index, _, _)| defenders[index].formation_slot);
        shuffle(&mut candidates, &mut self.controls.random);
        let cover = candidates.first().and_then(|&(index, slot, source)| {
            let holder = &mut defenders[index];
            let state = &holder.battle.actor.ability_states[slot];
            let probability = source.battle_values()?.probability_if_required?;
            if state.activated_this_turn || !self.controls.random.probability(probability) {
                return None;
            }
            super::normal_evasion::mark(&mut holder.battle.actor, Some(slot));
            Some(holder.instance_id)
        });
        active.cover = Cover::Resolved(cover);
        Ok(cover)
    }
}
