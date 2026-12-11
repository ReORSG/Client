//! Parses authored effect codes; execution rules remain in the master conversion pipeline.

mod attack;
mod stats;
pub use attack::{AttackCode, AttackModifier, AttackRange};
pub use stats::{StatCode, StatTarget, Stats};

pub const MAX_EFFECT_LEVEL: u8 = 8;
const MAX_REVIVE_LEVEL: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Weapon {
    Slash,
    Pierce,
    Strike,
    Ranged,
}

impl Weapon {
    fn parse(code: &str) -> Option<Self> {
        match code {
            "SLASH" => Some(Self::Slash),
            "PIERCE" => Some(Self::Pierce),
            "STRIKE" => Some(Self::Strike),
            "RANGED" => Some(Self::Ranged),
            _ => None,
        }
    }

    fn disadvantage(self) -> Self {
        match self {
            Self::Slash => Self::Pierce,
            Self::Pierce => Self::Slash,
            Self::Strike => Self::Ranged,
            Self::Ranged => Self::Strike,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatusCode {
    Blind,
    DisableAreaAttack,
    Poison,
    Silence,
    Sleep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MainEffect {
    Attack(AttackCode),
    Stat(StatCode),
    Status(StatusCode),
    HealAllFriends,
    HealMostDamagedFriend,
    ReviveFriend,
    NextNormalAttackDamage,
    Counter,
    Taunt,
    FollowUpFriend,
    NormalAttackDamage,
    MaxHp,
    StatusImmunity,
    DamageNullification,
}

impl MainEffect {
    pub fn parse(code: &str) -> Option<Self> {
        let special = match code {
            "ALL_FRIEND_HEAL_HP" => Some(Self::HealAllFriends),
            "FRIEND_MOST_DAMAGED_HEAL_HP" => Some(Self::HealMostDamagedFriend),
            "FRIEND_ONE_REVIVE" => Some(Self::ReviveFriend),
            "SELF_BUFF_NEXT_DAMAGE" => Some(Self::NextNormalAttackDamage),
            "SELF_COUNTER" => Some(Self::Counter),
            "SELF_TAUNT" => Some(Self::Taunt),
            "FOLLOW_UP_FRIEND_ATTACK" => Some(Self::FollowUpFriend),
            "SELF_BUFF_NORMAL_ATTACK_DAMAGE" => Some(Self::NormalAttackDamage),
            "SELF_BUFF_MAX_HP" => Some(Self::MaxHp),
            "SELF_IMMUNE_ENEMY_STATUS_SKILL" => Some(Self::StatusImmunity),
            "SELF_NULLIFY_RECEIVED_DAMAGE" => Some(Self::DamageNullification),
            _ => None,
        };
        if special.is_some() {
            return special;
        }
        if let Some(status) = code.strip_prefix("ENEMY_STATUS_") {
            return Some(Self::Status(match status {
                "BLIND" => StatusCode::Blind,
                "DISABLE_AOE" => StatusCode::DisableAreaAttack,
                "POISON" => StatusCode::Poison,
                "SILENCE" => StatusCode::Silence,
                "SLEEP" => StatusCode::Sleep,
                _ => return None,
            }));
        }
        AttackCode::parse(code)
            .map(Self::Attack)
            .or_else(|| StatCode::parse(code).map(Self::Stat))
    }

    pub fn requires_level(self) -> bool {
        !matches!(
            self,
            Self::Status(_)
                | Self::Counter
                | Self::Taunt
                | Self::FollowUpFriend
                | Self::StatusImmunity
                | Self::DamageNullification
        )
    }

    pub fn maximum_level(self) -> u8 {
        if self == Self::ReviveFriend {
            MAX_REVIVE_LEVEL
        } else {
            MAX_EFFECT_LEVEL
        }
    }

    pub fn requires_probability(self) -> bool {
        matches!(self, Self::Status(_))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SubEffect {
    DoubleDamage,
    CancelEnemyBuff,
    CancelFriendAbnormality,
    CancelFriendDebuff,
    SelfBuff(Stats),
    HealSelf,
    IgnoreDefense,
    RandomStatus,
    GuaranteedStatus,
    PoisonDamage,
    SelfDamage,
}

impl SubEffect {
    pub fn parse(code: &str) -> Option<Self> {
        match code {
            "DAMAGE_X2" => Some(Self::DoubleDamage),
            "ENEMY_CANCEL_BUFF" => Some(Self::CancelEnemyBuff),
            "FRIEND_CANCEL_ABNORMAL" => Some(Self::CancelFriendAbnormality),
            "FRIEND_CANCEL_DEBUFF" => Some(Self::CancelFriendDebuff),
            "SELF_HEAL_HP" => Some(Self::HealSelf),
            "IGNORE_ENEMY_DEF" => Some(Self::IgnoreDefense),
            "ENEMY_RANDOM_STATUS_INFLICT" => Some(Self::RandomStatus),
            "ENEMY_STATUS_INFLICT" => Some(Self::GuaranteedStatus),
            "ENEMY_POISON_DAMAGE" => Some(Self::PoisonDamage),
            "SELF_DAMAGE" => Some(Self::SelfDamage),
            _ => match Stats::parse(code.strip_prefix("SELF_BUFF_")?)? {
                Stats::Attack => Some(Self::SelfBuff(Stats::Attack)),
                Stats::Defense => Some(Self::SelfBuff(Stats::Defense)),
                Stats::AttackAndDefense => None,
            },
        }
    }

    pub fn requires_level(self) -> bool {
        matches!(self, Self::SelfBuff(_) | Self::HealSelf)
    }

    pub fn requires_probability(self) -> bool {
        self == Self::DoubleDamage
    }
}
