#[derive(Clone, Copy, serde::Deserialize)]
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
    const ADOPTED: [Self; 8] = [
        Self::Hortensia1,
        Self::Hortensia2,
        Self::Hortensia3,
        Self::SideStory1,
        Self::SideStory2,
        Self::SideStory3,
        Self::Zero,
        Self::Reloaded,
    ];
    const EPISODE_FACTOR: u32 = 100;
    const ZERO_RELOADED_PREFIX: u32 = 110_000;

    fn sid_prefix(self) -> u32 {
        if matches!(self, Self::Zero | Self::Reloaded) {
            Self::ZERO_RELOADED_PREFIX
        } else {
            0
        }
    }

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
        if !valid_id
            || u32::from(episode) >= Self::EPISODE_FACTOR
            || !episode_exists(self, incremental_id, episode)
        {
            return None;
        }
        // SID = prefix + incremental ID × 100 + the two-digit episode number.
        Some(
            self.sid_prefix()
                + u32::from(incremental_id) * Self::EPISODE_FACTOR
                + u32::from(episode),
        )
    }

    /// Decode a Quest selected from the confirmed inventory for this story part.
    pub fn episode_from_quest_id(
        self,
        quest_id: u32,
        episode_exists: impl FnOnce(Self, u16, u8) -> bool,
    ) -> Option<(u16, u8)> {
        let number = quest_id.checked_sub(self.sid_prefix())?;
        // Incremental ID = (SID - prefix) / 100; episode = (SID - prefix) % 100.
        let incremental = u16::try_from(number / Self::EPISODE_FACTOR).ok()?;
        let episode = u8::try_from(number % Self::EPISODE_FACTOR).ok()?;
        self.quest_id(incremental, episode, episode_exists)?;
        Some((incremental, episode))
    }

    /// Checks the ID format before the caller can consult the current episode inventory.
    pub(crate) fn has_quest_id_format(quest_id: u32) -> bool {
        Self::ADOPTED.iter().any(|part| {
            part.episode_from_quest_id(quest_id, |_, _, _| true)
                .is_some()
        })
    }

    /// A published adjacent episode in the same chapter establishes its immediate predecessor.
    /// A missing episode cannot establish a chapter boundary or prove a gap in a partial release.
    pub(crate) fn known_main_story_predecessor(
        quest: u32,
        episode_exists: impl Fn(u32) -> bool,
    ) -> Option<u32> {
        const MAIN_STORIES: [StoryPart; 5] = [
            StoryPart::Hortensia1,
            StoryPart::Hortensia2,
            StoryPart::Hortensia3,
            StoryPart::Zero,
            StoryPart::Reloaded,
        ];
        if !episode_exists(quest) {
            return None;
        }
        for part in MAIN_STORIES {
            if let Some((incremental, episode)) = part.episode_from_quest_id(quest, |_, _, _| true)
            {
                let previous =
                    part.quest_id(incremental, episode.checked_sub(1)?, |_, _, _| true)?;
                return episode_exists(previous).then_some(previous);
            }
        }
        None
    }
}

/// The caller supplies the complete, verified inventory for each main-story part.
/// A partial distribution cannot establish which Quest ends a part.
pub struct MainStoryProgression {
    predecessors: std::collections::BTreeMap<u32, Option<u32>>,
}

impl MainStoryProgression {
    pub fn from_verified_parts(
        hortensia: [&[u32]; 3],
        zero: &[u32],
        reloaded: &[u32],
    ) -> Result<Self, &'static str> {
        let parts = [
            (StoryPart::Hortensia1, hortensia[0]),
            (StoryPart::Hortensia2, hortensia[1]),
            (StoryPart::Hortensia3, hortensia[2]),
            (StoryPart::Zero, zero),
            (StoryPart::Reloaded, reloaded),
        ];
        let mut predecessors = std::collections::BTreeMap::new();
        let mut previous = None;
        for (part, quests) in parts {
            if quests.is_empty() || !quests.is_sorted() {
                return Err("Missing or unordered main-story episodes");
            }
            for &quest in quests {
                if part.episode_from_quest_id(quest, |_, _, _| true).is_none()
                    || predecessors.insert(quest, previous).is_some()
                {
                    return Err("Invalid or duplicate main-story Quest");
                }
                previous = Some(quest);
            }
        }
        Ok(Self { predecessors })
    }

    pub fn is_unlocked(
        &self,
        quest: u32,
        economy: &serde_json::Value,
    ) -> Result<Option<bool>, &'static str> {
        let Some(previous) = self.predecessors.get(&quest) else {
            return Ok(None);
        };
        let flags = super::storage::quest_clear_flags(economy)?;
        let has_cleared = |id| flags.contains_key(&format!("{id}.json"));
        Ok(Some(has_cleared(quest) || previous.is_none_or(has_cleared)))
    }

    /// Checks progression for viewing. Asset readiness and isolation are checked separately.
    pub fn is_viewing_unlocked(
        &self,
        quest: u32,
        economy: &serde_json::Value,
    ) -> Result<Option<bool>, &'static str> {
        let Some(unlocked) = self.is_unlocked(quest, economy)? else {
            return Ok(None);
        };
        let progress = super::progress::ProgressStatus::from_economy(economy)?;
        Ok(Some(
            progress.ownership_mode.is_some() && (unlocked || progress.story_unlock_all),
        ))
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

const KIND_FACTOR: u32 = 100_000;
const GROUP_FACTOR: u32 = 1_000;
pub const MIN_NORMAL_QUEST_ID: u32 = 1_000_000;
const MAX_NORMAL_QUEST_ID: u32 = 9_999_999;

pub(crate) fn has_supported_quest_id_format(id: u32) -> bool {
    id < MIN_NORMAL_QUEST_ID || NormalQuestNumber::from_id(id).is_some()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum NormalQuestKind {
    Daily = 10,
    CouManor = 11,
    Challenge = 12,
    GrandEscalier = 13,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NormalQuestNumber {
    pub kind: NormalQuestKind,
    pub group: u8,
    pub number: u16,
}

impl NormalQuestNumber {
    pub const LAST_WEEKDAY_INDEX: u8 = 6;

    /// Stage or floor N requires N - 1 in the same attribute group.
    pub(crate) fn prior_attribute_stage(self) -> Option<Self> {
        const FIRST_STAGE_OR_FLOOR: u16 = 1;
        (matches!(
            self.kind,
            NormalQuestKind::Challenge | NormalQuestKind::GrandEscalier
        ) && self.number > FIRST_STAGE_OR_FLOOR)
            .then(|| Self {
                number: self.number - 1,
                ..self
            })
    }

    pub fn quest_id(self) -> Option<u32> {
        let valid = match self.kind {
            NormalQuestKind::Daily => {
                self.group <= Self::LAST_WEEKDAY_INDEX && (1..=4).contains(&self.number)
            }
            NormalQuestKind::CouManor => self.group == 0 && (1..=999).contains(&self.number),
            NormalQuestKind::Challenge => self.group <= 3 && (1..=10).contains(&self.number),
            NormalQuestKind::GrandEscalier => self.group <= 3 && (1..=60).contains(&self.number),
        };
        if !valid {
            return None;
        }
        // Quest ID = kind × 100,000 + group × 1,000 + individual number.
        u32::from(self.kind as u8)
            .checked_mul(KIND_FACTOR)?
            .checked_add(u32::from(self.group).checked_mul(GROUP_FACTOR)?)?
            .checked_add(u32::from(self.number))
    }

    pub fn from_id(id: u32) -> Option<Self> {
        if !(MIN_NORMAL_QUEST_ID..=MAX_NORMAL_QUEST_ID).contains(&id) {
            return None;
        }
        // The decimal fields are kind = id / 100,000, group = (id / 1,000) % 100, number = id % 1,000.
        let kind = match id / KIND_FACTOR {
            value if value == NormalQuestKind::Daily as u32 => NormalQuestKind::Daily,
            value if value == NormalQuestKind::CouManor as u32 => NormalQuestKind::CouManor,
            value if value == NormalQuestKind::Challenge as u32 => NormalQuestKind::Challenge,
            value if value == NormalQuestKind::GrandEscalier as u32 => {
                NormalQuestKind::GrandEscalier
            }
            _ => return None,
        };
        let number = Self {
            kind,
            group: ((id / GROUP_FACTOR) % (KIND_FACTOR / GROUP_FACTOR)) as u8,
            number: (id % GROUP_FACTOR) as u16,
        };
        (number.quest_id()? == id).then_some(number)
    }
}

pub fn challenge_party_matches(
    attribute: game_logic::model::CharacterAttribute,
    party: &[game_logic::model::CharacterAttribute],
) -> bool {
    !party.is_empty() && party.iter().all(|member| *member == attribute)
}
