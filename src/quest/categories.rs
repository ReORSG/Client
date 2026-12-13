#[derive(Clone, Copy)]
pub enum StoryPart {
    Hortensia1,
    Hortensia2,
    Hortensia3,
    SideStory1,
    SideStory2,
    SideStory3,
    Zero,
    Reloaded,
}

impl StoryPart {
    /// The caller must verify the episode against the published story inventory.
    pub fn quest_id(
        self,
        incremental_id: u16,
        episode: u8,
        episode_exists: impl FnOnce(Self, u16, u8) -> bool,
    ) -> Option<u32> {
        let valid_id = match self {
            Self::Hortensia1 => matches!(incremental_id, 111..=122),
            Self::Hortensia2 => matches!(incremental_id, 123..=134),
            Self::Hortensia3 => matches!(incremental_id, 135..=150 | 195..=197),
            Self::SideStory1 => matches!(incremental_id, 251..=262),
            Self::SideStory2 => matches!(incremental_id, 263..=273),
            Self::SideStory3 => matches!(incremental_id, 274..=289),
            Self::Zero => matches!(incremental_id, 0..=15),
            Self::Reloaded => matches!(incremental_id, 16..=26),
        };
        if !valid_id || episode > 99 || !episode_exists(self, incremental_id, episode) {
            return None;
        }
        let prefix = if matches!(self, Self::Zero | Self::Reloaded) {
            110_000
        } else {
            0
        };
        // SID = prefix + incremental ID × 100 + the two-digit episode number.
        Some(prefix + u32::from(incremental_id) * 100 + u32::from(episode))
    }
}

pub fn grand_key_cost(floor: u8) -> Option<u8> {
    match floor {
        1..=20 => Some(1),
        21..=40 => Some(2),
        41..=60 => Some(3),
        _ => None,
    }
}

pub const COU_MANOR_DURATION_SECONDS: u64 = 900;

pub fn challenge_party_matches(
    attribute: game_logic::model::CharacterAttribute,
    party: &[game_logic::model::CharacterAttribute],
) -> bool {
    !party.is_empty() && party.iter().all(|member| *member == attribute)
}
