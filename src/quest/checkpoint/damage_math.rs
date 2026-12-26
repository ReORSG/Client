use crate::assets::game_assets::Sources;
use game_logic::{
    Error,
    damage::{self, Normal, Samples},
    model::{CharacterBattle, HitPoints},
    pseudorandom::Random,
};

const DEF_COEFFICIENT: f32 = f32::from_bits(0x3eaa_aaab);

pub(super) fn rolled_base(
    attack: f32,
    defense: f32,
    samples: &mut impl Samples,
) -> Result<f32, Error> {
    // Base = fma(-coefficient, DEF, ATK) × R, with a single rounding for subtraction.
    Ok((-DEF_COEFFICIENT).mul_add(defense, attack) * damage::multiplier(samples)?)
}

pub(super) fn normal(input: Normal, samples: &mut impl Samples) -> Result<f32, Error> {
    let values = [
        input.attack,
        input.defense,
        input.hp_bonus,
        input.tray,
        input.reduction,
    ];
    if values
        .into_iter()
        .chain(input.multipliers)
        .any(|value| !value.is_finite() || value < 0.0)
    {
        return Err(Error::InvalidValue("damage input"));
    }
    // B = (ATK − F) × R + HP bonus; D = min(MinimumAdjust(B × M) × tray, cap) × reduction factor.
    let base = rolled_base(input.attack, input.defense, samples)? + input.hp_bonus;
    let modifiers = input
        .multipliers
        .into_iter()
        .fold(1.0, |product, value| product * value);
    let adjusted = damage::minimum_adjust(base * modifiers, samples)?;
    let capped = (adjusted * input.tray).min(damage::MAX_DAMAGE);
    Ok(capped * (1.0 - input.reduction).max(0.0))
}

pub(super) fn secondary(
    attack: f32,
    defense: f32,
    samples: &mut impl Samples,
) -> Result<f32, Error> {
    if [attack, defense]
        .into_iter()
        .any(|value| !value.is_finite() || value < 0.0)
    {
        return Err(Error::InvalidValue("damage input"));
    }
    // D = min(MinimumAdjust((ATK − F) × R), cap) for Quest's unmodified reactions.
    let base = rolled_base(attack, defense, samples)?;
    Ok(damage::minimum_adjust(base, samples)?.min(damage::MAX_DAMAGE))
}

pub(super) fn resolves_lethal_survival(
    actor: &mut CharacterBattle,
    previous_hp: f32,
    damage: f32,
    sources: &Sources,
    random: &mut Random,
) -> Result<bool, Error> {
    // Only a hit that would reduce positive HP to zero can roll for survival.
    if !(previous_hp > 0.0 && damage >= previous_hp) {
        return Ok(false);
    }
    for state in &mut actor.ability_states {
        if state.ability_id == 0 || state.activation_count != 0 || state.activated_this_turn {
            continue;
        }
        let source = sources
            .abilities
            .get(&state.ability_id)
            .ok_or(Error::InvalidValue("missing Quest Ability"))?;
        if source.effect != "SELF_SURVIVE_HP1" || source.condition != "ON_LETHAL_DAMAGE" {
            continue;
        }
        let rate = source
            .battle_values()
            .and_then(|values| values.probability_if_required)
            .ok_or(Error::InvalidValue(
                "missing Quest lethal survival probability",
            ))?;
        let activated = random.probability(rate);
        if activated {
            state.activation_count = 1;
            state.activated_this_turn = true;
        }
        return Ok(activated);
    }
    Ok(false)
}

fn apply_resolved_damage(hp: &mut HitPoints, damage: f32, survived: bool) -> f32 {
    let before = hp.current_hp;
    // HP loss = previous HP − resulting HP, with lethal survival leaving min(previous HP, 1).
    if survived {
        hp.current_hp = before.min(1.0);
    } else {
        hp.damage(damage);
    }
    before - hp.current_hp
}

pub(super) struct ResolvedDamage {
    pub(super) damage: f32,
    pub(super) hp_loss: f32,
    pub(super) remaining_hp: f32,
}

pub(super) fn resolve_damage(
    actor: &mut CharacterBattle,
    damage: f32,
    sources: &Sources,
    random: &mut Random,
) -> Result<ResolvedDamage, Error> {
    let before = actor.hp.current_hp;
    let survived = resolves_lethal_survival(actor, before, damage, sources, random)?;
    let hp_loss = apply_resolved_damage(&mut actor.hp, damage, survived);
    Ok(ResolvedDamage {
        damage: reported_damage(damage, hp_loss, survived),
        hp_loss,
        remaining_hp: actor.hp.current_hp,
    })
}

pub(super) fn reported_damage(damage: f32, hp_loss: f32, survived: bool) -> f32 {
    // Report the actual HP loss after lethal survival, and the rolled damage otherwise.
    if survived { hp_loss } else { damage }
}

#[cfg(test)]
mod tests {
    use super::*;
    use game_logic::pseudorandom::Random;

    struct FixedMultiplier(Random);

    impl Samples for FixedMultiplier {
        fn unit(&mut self) -> Result<f32, Error> {
            Ok(0.5)
        }

        fn minimum_offset(&mut self) -> Result<f32, Error> {
            self.0.minimum_offset()
        }
    }

    #[test]
    fn normal_and_reaction_damage_draw_at_the_binary32_defense_boundary() {
        let attack = f32::from_bits(0x43d6_2aaa);
        let defense = 385.0;
        let mut normal_samples = FixedMultiplier(Random::from_state(0));
        let mut reaction_samples = FixedMultiplier(Random::from_state(0));
        let input = Normal {
            attack,
            defense,
            hp_bonus: 0.0,
            multipliers: [1.0; 6],
            tray: 1.0,
            reduction: 0.0,
        };
        let normal_damage = normal(input, &mut normal_samples).unwrap();
        let reaction_damage = secondary(attack, defense, &mut reaction_samples).unwrap();
        assert_eq!(normal_damage.to_bits(), 0x4395_ffff);
        assert_eq!(normal_damage.to_bits(), reaction_damage.to_bits());
        assert_eq!(normal_samples.0.state(), 1_876_011_003_808_476_466);
        assert_eq!(normal_samples.0.state(), reaction_samples.0.state());
    }
}
