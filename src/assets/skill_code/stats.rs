use super::Weapon;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stats {
    Attack,
    Defense,
    AttackAndDefense,
}

impl Stats {
    pub(super) fn parse(code: &str) -> Option<Self> {
        match code {
            "ATK" => Some(Self::Attack),
            "DEF" => Some(Self::Defense),
            "ATK_DEF" => Some(Self::AttackAndDefense),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatTarget {
    SelfOnly,
    AllFriends,
    AllEnemies,
    OneEnemy,
    FriendWeapon(Weapon),
    EnemyWeapon(Weapon),
}

impl StatTarget {
    fn parse(code: &str) -> Option<Self> {
        match code {
            "SELF" => Some(Self::SelfOnly),
            "ALL_FRIEND" => Some(Self::AllFriends),
            "ALL_ENEMY" => Some(Self::AllEnemies),
            "ENEMY_ONE" => Some(Self::OneEnemy),
            _ => {
                let (side, weapon) = code.split_once('_')?;
                let weapon = Weapon::parse(weapon)?;
                match side {
                    "FRIEND" => Some(Self::FriendWeapon(weapon)),
                    "ENEMY" => Some(Self::EnemyWeapon(weapon)),
                    _ => None,
                }
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatCode {
    pub target: StatTarget,
    pub stats: Stats,
    pub increase: bool,
}

impl StatCode {
    pub(super) fn parse(code: &str) -> Option<Self> {
        let (target, stats, increase) = match code.split_once("_BUFF_") {
            Some((target, stats)) => (target, stats, true),
            None => {
                let (target, stats) = code.split_once("_DEBUFF_")?;
                (target, stats, false)
            }
        };
        let target = StatTarget::parse(target)?;
        let stats = Stats::parse(stats)?;
        let allowed = match (target, increase) {
            (StatTarget::SelfOnly | StatTarget::AllFriends | StatTarget::FriendWeapon(_), true)
            | (StatTarget::AllEnemies | StatTarget::OneEnemy | StatTarget::EnemyWeapon(_), false) => {
                true
            }
            (StatTarget::SelfOnly, false) => stats == Stats::Defense,
            _ => false,
        };
        allowed.then_some(Self {
            target,
            stats,
            increase,
        })
    }
}
