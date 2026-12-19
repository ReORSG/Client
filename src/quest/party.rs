//! Offline equipment belongs to the saved party, independently of Server ownership.
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const SCHEMA_VERSION: u32 = 3;
const SAVED_COLLECTION_SCHEMA: u64 = 5;
const MAX_SAVED_PARTIES: usize = 8;
pub const MAX_REVISION: u64 = MAX_SAFE_INTEGER;
pub(crate) const UNSUPPORTED_SCHEMA: &str = "unsupported Quest party schema";
pub(super) const SLOT_COUNT: usize = 2;
pub(super) const MAX_OWNED_QUEST_MEMBERS: usize = 4;
pub(super) const OWNED_MEMBER_LIMIT_ERROR: &str = "自分のキャラクターは最大4体まで配置できます。";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedParties {
    schema_version: u32,
    pub revision: u64,
    parties: Vec<SavedParty>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct SavedParty {
    party_id: u64,
    party_name: String,
    formation_id: u32,
    members: Vec<SavedMember>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct SavedMember {
    owned_instance_id: u64,
    character_id: u32,
    position_no: u8,
    ability_ids: [u32; SLOT_COUNT],
}

impl SavedParties {
    pub fn parse(text: &str) -> Result<Self, String> {
        let value: serde_json::Value = crate::serialization::json::parse(text)?;
        if !value.is_object() {
            return Err("invalid Quest party collection".into());
        }
        if value["schema_version"].as_u64() != Some(SAVED_COLLECTION_SCHEMA) {
            return Err(UNSUPPORTED_SCHEMA.into());
        }
        let saved: Self = serde_json::from_value(value).map_err(|error| error.to_string())?;
        if !(1..=MAX_REVISION).contains(&saved.revision) {
            return Err("invalid Quest party collection revision".into());
        }
        if saved.parties.len() > MAX_SAVED_PARTIES {
            return Err("too many saved Quest parties".into());
        }
        let mut party_ids = BTreeSet::new();
        for party in &saved.parties {
            let mut instances = BTreeSet::new();
            if !(1..=MAX_SAFE_INTEGER).contains(&party.party_id)
                || !party_ids.insert(party.party_id)
                || party.members.len() > MAX_OWNED_QUEST_MEMBERS
                || party.members.iter().any(|member| {
                    !(1..=MAX_SAFE_INTEGER).contains(&member.owned_instance_id)
                        || !instances.insert(member.owned_instance_id)
                })
            {
                return Err("invalid or duplicate Quest party or instance ID".into());
            }
            party.snapshot().validate_structure()?;
        }
        Ok(saved)
    }

    pub fn available_ids(
        &self,
        economy: &serde_json::Value,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<Vec<u64>, String> {
        let owned = owned_ids(economy)?;
        Ok(self
            .parties
            .iter()
            .filter_map(|party| party.project(&owned, sources).ok().map(|_| party.party_id))
            .collect())
    }

    pub fn project(
        &self,
        party_id: u64,
        economy: &serde_json::Value,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<QuestPartyData, String> {
        let selected = self
            .parties
            .iter()
            .find(|party| party.party_id == party_id)
            .ok_or("Quest party is not selected or no longer available")?;
        let snapshot = selected.project(&owned_ids(economy)?, sources)?;
        Ok(QuestPartyData {
            schema_version: SCHEMA_VERSION,
            revision: self.revision,
            formation_id: snapshot.formation_id,
            members: snapshot.members,
        })
    }

    pub fn validate_changes(
        &self,
        previous: Option<&Self>,
        economy: &serde_json::Value,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<(), String> {
        let owned = owned_ids(economy)?;
        let existing = previous
            .into_iter()
            .flat_map(|saved| &saved.parties)
            .map(|party| (party.party_id, party))
            .collect::<std::collections::BTreeMap<_, _>>();
        for party in &self.parties {
            if existing.get(&party.party_id).copied() != Some(party) {
                party.project(&owned, sources)?;
            }
        }
        Ok(())
    }
}

fn owned_ids(economy: &serde_json::Value) -> Result<std::collections::BTreeMap<u64, u64>, String> {
    Ok(super::storage::economy_inventory(economy)?
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| {
            let id = entry["owned_instance_id"].as_u64()?;
            (id != 0).then(|| (id, entry["character_id"].as_u64().unwrap()))
        })
        .collect())
}

impl SavedParty {
    fn snapshot(&self) -> Snapshot {
        Snapshot {
            formation_id: self.formation_id,
            members: self
                .members
                .iter()
                .map(|member| Member {
                    character_id: member.character_id,
                    position_no: member.position_no,
                    ability_ids: member.ability_ids,
                    follower_character_ids: Default::default(),
                })
                .collect(),
        }
    }

    fn project(
        &self,
        owned: &std::collections::BTreeMap<u64, u64>,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<Snapshot, String> {
        if self.members.iter().any(|member| {
            owned.get(&member.owned_instance_id) != Some(&u64::from(member.character_id))
        }) {
            return Err(
                "Quest party references a character instance that is no longer owned".into(),
            );
        }
        let snapshot = self.snapshot();
        snapshot.validate(sources)?;
        Ok(snapshot)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QuestPartyData {
    pub schema_version: u32,
    pub revision: u64,
    pub formation_id: u32,
    pub members: Vec<Member>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub formation_id: u32,
    #[serde(deserialize_with = "snapshot_members")]
    pub members: Vec<Member>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Member {
    pub character_id: u32,
    pub position_no: u8,
    pub ability_ids: [u32; SLOT_COUNT],
    #[serde(default)]
    pub follower_character_ids: [u32; game_logic::follower::FOLLOWER_SLOT_COUNT],
}

fn snapshot_members<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<Member>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(deserializer)?;
    values
        .into_iter()
        .map(|value| {
            if value.get("follower_character_ids").is_none() {
                return Err(serde::de::Error::missing_field("follower_character_ids"));
            }
            serde_json::from_value(value).map_err(serde::de::Error::custom)
        })
        .collect()
}

impl Member {
    pub fn battle_stats(
        &self,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<game_logic::model::PartyCharacterStatus, String> {
        const FOLLOWER_STAT_RATE: f32 = 0.1;
        let body = sources
            .characters
            .get(&self.character_id)
            .ok_or("Unknown Quest Character")?;
        let mut stats = body.battle_stats().map_err(|error| error.to_string())?;
        // Each final stat = body + follower[0] * 0.1 + follower[1] * 0.1 in f32 slot order.
        for id in self
            .follower_character_ids
            .into_iter()
            .filter(|&id| id != 0)
        {
            let follower = sources
                .characters
                .get(&id)
                .ok_or("Unknown fixed Quest follower")?;
            stats.max_hp += follower.hp as f32 * FOLLOWER_STAT_RATE;
            stats.attack += f32::from(follower.attack) * FOLLOWER_STAT_RATE;
            stats.defense += f32::from(follower.defense) * FOLLOWER_STAT_RATE;
        }
        Ok(stats)
    }
}

impl QuestPartyData {
    pub(crate) fn parse_saved(text: &str) -> Result<Self, String> {
        let value: serde_json::Value = crate::serialization::json::parse(text)?;
        if !value.is_object() {
            return Err("invalid Quest party data".into());
        }
        if value["schema_version"].as_u64() != Some(u64::from(SCHEMA_VERSION)) {
            return Err(UNSUPPORTED_SCHEMA.into());
        }
        serde_json::from_value(value).map_err(|error| error.to_string())
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            formation_id: self.formation_id,
            members: self.members.clone(),
        }
    }

    pub fn validate(&self, sources: &crate::assets::game_assets::Sources) -> Result<(), String> {
        if self.schema_version != SCHEMA_VERSION || !(1..=MAX_REVISION).contains(&self.revision) {
            return Err("invalid Quest party schema or revision".into());
        }
        validate_members(self.formation_id, &self.members, sources)
    }
}

impl Snapshot {
    pub fn follower_rank_ids(&self) -> BTreeSet<u32> {
        let base = crate::assets::character_source::base_character_id;
        self.members
            .iter()
            .filter(|member| member.follower_character_ids.iter().any(|&id| id != 0))
            .flat_map(|member| {
                std::iter::once(member.character_id).chain(member.follower_character_ids)
            })
            .filter(|&id| id != 0)
            .map(base)
            .collect()
    }

    pub fn validate_follower_ranks(
        &self,
        ranks: &std::collections::BTreeMap<u32, u8>,
    ) -> Result<(), String> {
        for member in &self.members {
            for (slot, &id) in member
                .follower_character_ids
                .iter()
                .enumerate()
                .filter(|(_, id)| **id != 0)
            {
                super::party_storage::validate_follower_rank(member.character_id, id, slot, ranks)?;
            }
        }
        Ok(())
    }

    pub(crate) fn validate_quest_attribute(
        &self,
        quest_id: u32,
        sources: &crate::assets::game_assets::Sources,
    ) -> Result<(), String> {
        validate_quest_character_attributes(
            quest_id,
            self.members.iter().map(|member| member.character_id),
            sources,
        )
    }

    pub fn validate_structure(&self) -> Result<(), String> {
        validate_member_structure(&self.members)
    }

    pub(super) fn validate_structure_with_helper(
        &self,
        helper_position: Option<u8>,
    ) -> Result<(), String> {
        validate_member_structure_with_helper(&self.members, helper_position)
    }

    pub fn validate(&self, sources: &crate::assets::game_assets::Sources) -> Result<(), String> {
        validate_members(self.formation_id, &self.members, sources)
    }

    pub(super) fn validate_with_helper(
        &self,
        sources: &crate::assets::game_assets::Sources,
        helper_position: Option<u8>,
    ) -> Result<(), String> {
        validate_members_with_helper(self.formation_id, &self.members, sources, helper_position)
    }
}

pub(crate) fn validate_quest_character_attributes(
    quest_id: u32,
    characters: impl Iterator<Item = u32>,
    sources: &crate::assets::game_assets::Sources,
) -> Result<(), String> {
    use super::categories::{NormalQuestKind, NormalQuestNumber, challenge_party_matches};
    use game_logic::model::CharacterAttribute;

    let Some(number) = NormalQuestNumber::from_id(quest_id)
        .filter(|number| number.kind == NormalQuestKind::Challenge)
    else {
        return Ok(());
    };
    let required =
        CharacterAttribute::try_from(u32::from(number.group)).map_err(|error| error.to_string())?;
    let attributes = characters
        .map(|character_id| {
            let source = sources
                .characters
                .get(&character_id)
                .ok_or("Unknown Quest party member".to_owned())?;
            CharacterAttribute::try_from(u32::from(source.attribute))
                .map_err(|error| error.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    if !challenge_party_matches(required, &attributes) {
        return Err("チャレンジクエストは対象属性のキャラクターのみで出撃できます。".into());
    }
    Ok(())
}

pub(super) fn validate_member_structure(members: &[Member]) -> Result<(), String> {
    validate_member_structure_with_helper(members, None)
}

fn validate_member_structure_with_helper(
    members: &[Member],
    helper_position: Option<u8>,
) -> Result<(), String> {
    if !(1..=game_logic::formation::MAX_PARTY_SIZE).contains(&members.len()) {
        return Err("invalid Quest party member count".into());
    }
    let mut characters = BTreeSet::new();
    let mut positions = super::placement::OccupiedSlots::default();
    for member in members {
        if member.character_id == u32::MAX
            || !positions.insert(member.position_no)
            || member.ability_ids.contains(&u32::MAX)
            || (member.ability_ids[0] != 0 && member.ability_ids[0] == member.ability_ids[1])
        {
            return Err("invalid Quest party member or equipment".into());
        }
        if Some(member.position_no) != helper_position
            && !characters.insert(crate::assets::character_source::base_character_id(
                member.character_id,
            ))
        {
            return Err("同じキャラクターは、別バージョンを含めて1体だけ配置できます。".into());
        }
        let base = crate::assets::character_source::base_character_id;
        let mut follower_bases = BTreeSet::from([base(member.character_id)]);
        for id in member
            .follower_character_ids
            .into_iter()
            .filter(|&id| id != 0)
        {
            if id == u32::MAX || !follower_bases.insert(base(id)) {
                return Err("invalid or duplicate Quest follower".into());
            }
        }
    }
    Ok(())
}

fn validate_members(
    formation_id: u32,
    members: &[Member],
    sources: &crate::assets::game_assets::Sources,
) -> Result<(), String> {
    validate_members_with_helper(formation_id, members, sources, None)
}

fn validate_members_with_helper(
    formation_id: u32,
    members: &[Member],
    sources: &crate::assets::game_assets::Sources,
    helper_position: Option<u8>,
) -> Result<(), String> {
    validate_member_structure_with_helper(members, helper_position)?;
    let formation = sources
        .formations
        .get(&formation_id)
        .ok_or("unknown Quest Formation")?;
    for member in members {
        let character = sources
            .characters
            .get(&member.character_id)
            .ok_or("unknown Quest Character")?;
        if !formation.positions.contains_key(&member.position_no) {
            return Err("unoccupied Quest Formation position".into());
        }
        validate_abilities(character.attribute, &member.ability_ids, sources)?;
        if member
            .follower_character_ids
            .iter()
            .any(|id| *id != 0 && !sources.characters.contains_key(id))
        {
            return Err("unknown fixed Quest follower".into());
        }
    }
    Ok(())
}

pub(super) fn validate_abilities(
    attribute: u8,
    abilities: &[u32; SLOT_COUNT],
    sources: &crate::assets::game_assets::Sources,
) -> Result<(), String> {
    let mut groups = [None; SLOT_COUNT];
    for (slot, id) in abilities.iter().enumerate().filter(|(_, id)| **id != 0) {
        let ability = sources.abilities.get(id).ok_or("unknown Quest Ability")?;
        let invalid = "invalid Quest Ability attribute or duplicate effect";
        if !ability.allowed_attributes.contains(&attribute) {
            return Err(invalid.into());
        }
        let group = Some(effect_group(ability)?);
        if groups[..slot].contains(&group) {
            return Err(invalid.into());
        }
        groups[slot] = group;
    }
    Ok(())
}

pub(crate) fn effect_group(
    ability: &crate::assets::ability_source::AbilitySource,
) -> Result<&str, String> {
    let effect = ability.effect.as_str();
    if ability.condition == "SCALE_WITH_ALLY_KO_COUNT" {
        return match effect {
            "SELF_BUFF_ATK" | "SELF_BUFF_DEF" => Ok("ALLY_KO_STAT"),
            _ => Err("unsupported KO Ability combination".into()),
        };
    }
    Ok(match effect {
        "SELF_BUFF_ATK"
        | "SELF_BUFF_DEF"
        | "SELF_BUFF_ATK_DEF"
        | "FRIEND_ONE_BUFF_ATK"
        | "FRIEND_ONE_BUFF_DEF"
        | "ALL_FRIEND_BUFF_ATK"
        | "ALL_FRIEND_BUFF_DEF" => "BUFF",
        "ENEMY_ONE_DEBUFF_ATK"
        | "ENEMY_ONE_DEBUFF_DEF"
        | "ALL_ENEMY_DEBUFF_ATK"
        | "ALL_ENEMY_DEBUFF_DEF" => "DEBUFF",
        "SELF_BUFF_NORMAL_ATTACK_DAMAGE" | "ENEMY_ONE_DAMAGE_X2" => "DAMAGE_INCREASE",
        "COVER_FRIEND" | "SELF_TAKE_ALL_DAMAGE" => "COVER",
        "SELF_EVADE"
        | "SELF_RESIST_SILENCE"
        | "SELF_RESIST_NO_AREA_ATTACK"
        | "SELF_RESIST_BLIND" => "AVOIDANCE",
        "ENEMY_INFLICT_COMA"
        | "ENEMY_INFLICT_POISON"
        | "ENEMY_INFLICT_NO_AREA_ATTACK"
        | "ENEMY_INFLICT_BLIND" => "STATUS_ATTACK",
        "FRIEND_HEAL_HP" | "SELF_HEAL_HP" => "HEAL",
        _ => effect,
    })
}
