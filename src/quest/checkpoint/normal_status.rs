use super::normal_evasion;
use crate::{assets::game_assets::Sources, quest::runtime::status};
use game_logic::{
    model::{CharacterBattle, StatusAbnormalityID as Status},
    pseudorandom::Random,
    status_abnormality,
};

#[derive(Default)]
pub(super) struct Outcome {
    pub(super) source_slot: Option<usize>,
    pub(super) applied: Option<Status>,
}

pub(super) fn evaluate(
    source: &CharacterBattle,
    recipient: &mut CharacterBattle,
    covered: bool,
    immune: bool,
    sources: &Sources,
    random: &mut Random,
) -> Outcome {
    let Some((slot, status, ability)) =
        source
            .ability_states
            .iter()
            .enumerate()
            .find_map(|(slot, state)| {
                let ability = sources.abilities.get(&state.ability_id)?;
                if state.activated_this_turn || ability.condition != "ON_ATTACK" {
                    return None;
                }
                let status = match ability.effect.as_str() {
                    "ENEMY_INFLICT_COMA" => Status::Coma,
                    "ENEMY_INFLICT_POISON" => Status::Poison,
                    "ENEMY_INFLICT_NO_AREA_ATTACK" => Status::RangeAttackDisabled,
                    "ENEMY_INFLICT_BLIND" => Status::Blindness,
                    _ => return None,
                };
                Some((slot, status, ability))
            })
    else {
        return Outcome::default();
    };
    if status != Status::Coma && status_abnormality::contains(recipient, status) {
        return Outcome::default();
    }
    let Some(rate) = ability
        .battle_values()
        .and_then(|values| values.probability_if_required)
    else {
        return Outcome::default();
    };
    if !random.probability(rate) {
        return Outcome::default();
    }
    if !covered && resists(recipient, status, sources, random) {
        return Outcome {
            source_slot: Some(slot),
            applied: None,
        };
    }
    let applied = (!immune && status::apply(recipient, status)).then_some(status);
    Outcome {
        source_slot: Some(slot),
        applied,
    }
}

pub(super) fn resists(
    recipient: &mut CharacterBattle,
    status: Status,
    sources: &Sources,
    random: &mut Random,
) -> bool {
    let effect = match status {
        Status::Silence => "SELF_RESIST_SILENCE",
        Status::RangeAttackDisabled => "SELF_RESIST_NO_AREA_ATTACK",
        Status::Blindness => "SELF_RESIST_BLIND",
        _ => return false,
    };
    let resisted = normal_evasion::roll(
        recipient,
        effect,
        "ON_STATUS_INFLICT_ATTEMPT",
        sources,
        random,
    );
    normal_evasion::mark(recipient, resisted);
    resisted.is_some()
}
