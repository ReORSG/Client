use crate::assets::game_assets::Sources;
use game_logic::{model::CharacterBattle, pseudorandom::Random};

#[derive(Default)]
pub(super) struct Evasion {
    pub(super) defender_slot: Option<usize>,
    pub(super) attacker_slot: Option<usize>,
}

pub(super) fn roll(
    actor: &CharacterBattle,
    effect: &str,
    condition: &str,
    sources: &Sources,
    random: &mut Random,
) -> Option<usize> {
    let (index, source) = actor
        .ability_states
        .iter()
        .enumerate()
        .find_map(|(index, state)| {
            let source = sources.abilities.get(&state.ability_id)?;
            (source.effect == effect && source.condition == condition).then_some((index, source))
        })?;
    roll_slot(actor, index, source, random).then_some(index)
}

pub(super) fn roll_slot(
    actor: &CharacterBattle,
    slot: usize,
    source: &crate::assets::ability_source::AbilitySource,
    random: &mut Random,
) -> bool {
    let state = &actor.ability_states[slot];
    source.battle_values().is_some_and(|values| {
        !state.activated_this_turn
            && state.activation_count < values.max_activations
            && values
                .probability_if_required
                .is_some_and(|rate| random.probability(rate))
    })
}

pub(super) fn evaluate(
    attacker: &CharacterBattle,
    defender: &CharacterBattle,
    sources: &Sources,
    random: &mut Random,
) -> Evasion {
    let Some(slot) = roll(defender, "SELF_EVADE", "ON_ENEMY_ATTACK", sources, random) else {
        return Evasion::default();
    };
    match roll(
        attacker,
        "IGNORE_ENEMY_EVASION",
        "ON_ATTACK",
        sources,
        random,
    ) {
        Some(index) => Evasion {
            attacker_slot: Some(index),
            defender_slot: None,
        },
        None => Evasion {
            attacker_slot: None,
            defender_slot: Some(slot),
        },
    }
}

pub(super) fn mark(actor: &mut CharacterBattle, slot: Option<usize>) {
    if let Some(index) = slot {
        let state = &mut actor.ability_states[index];
        state.activated_this_turn = true;
        state.activation_count = state.activation_count.saturating_add(1);
    }
}
