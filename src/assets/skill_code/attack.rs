use super::Weapon;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttackRange {
    AllEnemies,
    OneEnemy,
    Horizontal,
    Vertical,
    VerticalTriple,
    Cross,
    DiagonalCross,
    Random { minimum: u8, maximum: u8 },
}

impl AttackRange {
    fn parse(code: &str) -> Option<Self> {
        match code {
            "ALL_ENEMY_ATTACK" => Some(Self::AllEnemies),
            "ENEMY_ONE_ATTACK" => Some(Self::OneEnemy),
            "H_LINE" => Some(Self::Horizontal),
            "V_LINE" => Some(Self::Vertical),
            "V_LINE_3" => Some(Self::VerticalTriple),
            "CROSS" => Some(Self::Cross),
            "X_CROSS" => Some(Self::DiagonalCross),
            _ => Self::random(code.strip_prefix("RND_")?),
        }
    }

    fn random(code: &str) -> Option<Self> {
        fn count(value: &str) -> Option<u8> {
            if value.len() != 1 {
                return None;
            }
            value.parse().ok()
        }
        let (minimum, maximum) = match code.split_once('_') {
            Some((minimum, maximum)) => {
                let minimum = count(minimum)?;
                let maximum = count(maximum)?;
                if minimum == maximum {
                    return None;
                }
                (minimum, maximum)
            }
            None => {
                let count = count(code)?;
                (count, count)
            }
        };
        // Registered variable-hit syntax uses maximum = minimum + 3; fixed counts use one token.
        let supported = if minimum == maximum {
            (3..=7).contains(&minimum)
        } else {
            (minimum, maximum) == (1, 2) || (1..=4).contains(&minimum) && maximum == minimum + 3
        };
        supported.then_some(Self::Random { minimum, maximum })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttackModifier {
    None,
    ChestPriority,
    IncreasingDamage,
    WeaponAffinity {
        advantage: Weapon,
        disadvantage: Weapon,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AttackCode {
    pub range: AttackRange,
    pub fixed_damage: bool,
    pub modifier: AttackModifier,
}

impl AttackCode {
    pub(super) fn parse(code: &str) -> Option<Self> {
        let (fixed_damage, code) = match code.strip_prefix("FLAT_") {
            Some(rest) => (true, rest),
            None => (false, code),
        };
        let (base, modifier) = if let Some(base) = code.strip_suffix("_CHEST_BONUS") {
            (base, AttackModifier::ChestPriority)
        } else if let Some(base) = code.strip_suffix("_RAMP") {
            (base, AttackModifier::IncreasingDamage)
        } else if let Some((base, affinity)) = code.split_once("_ADV_") {
            let (advantage, disadvantage) = affinity.split_once("_DIS_")?;
            (
                base,
                AttackModifier::WeaponAffinity {
                    advantage: Weapon::parse(advantage)?,
                    disadvantage: Weapon::parse(disadvantage)?,
                },
            )
        } else {
            (code, AttackModifier::None)
        };
        let parsed = Self {
            range: AttackRange::parse(base)?,
            fixed_damage,
            modifier,
        };
        parsed.supported().then_some(parsed)
    }

    fn supported(self) -> bool {
        use AttackModifier::*;
        use AttackRange::*;
        if self.fixed_damage {
            if self.range == VerticalTriple {
                return false;
            }
            return self.modifier == None
                && match self.range {
                    Random { minimum, maximum } => minimum == maximum && (3..=5).contains(&minimum),
                    _ => true,
                };
        }
        match self.modifier {
            None => true,
            ChestPriority => matches!(self.range, OneEnemy | Vertical),
            IncreasingDamage => {
                self.range
                    == Random {
                        minimum: 2,
                        maximum: 5,
                    }
            }
            WeaponAffinity {
                advantage,
                disadvantage,
            } => {
                if advantage.disadvantage() != disadvantage {
                    return false;
                }
                match self.range {
                    Horizontal | Vertical => true,
                    Cross => advantage == Weapon::Pierce,
                    DiagonalCross => advantage == Weapon::Ranged,
                    _ => false,
                }
            }
        }
    }
}
