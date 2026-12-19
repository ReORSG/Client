use super::party::MAX_REVISION;
use crate::assets::{character_source::base_character_id, game_assets::Sources};
use game_logic::model::Rarity;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

mod draft;
mod initialization;

#[cfg(target_arch = "wasm32")]
pub(crate) use draft::LAST_PARTY_MEMBER;
pub use draft::{candidate, edit_members, revision};
pub(super) use initialization::remove_duplicate_initial_characters;
pub use initialization::{
    InitialQuestEconomy, initial_quest_parties, prepare_initial_quest_economy,
    prepare_initial_quest_economy_after_reset, prepare_ownership_reset, prepare_placement_reset,
    verify_initial_party_journal,
};
pub(crate) use initialization::{
    verify_ownership_reset_party_journal, verify_placement_reset_party_journal,
};

pub const REVISION_CONFLICT: &str = "編成の保存状態が変更されています。";

pub(super) const INITIAL_MEMBER_COUNT: usize = 3;
pub(super) const SAVED_PARTY_COUNT: u32 = 8;
pub(crate) const PLACEMENT_SCHEMA_VERSION: u32 = 6;
const MAX_PARTY_NAME_SCALARS: usize = 8;
const EQUIPMENT_SLOT_COUNT: usize = 2;
pub(super) const UNIT_SETTINGS_REVISION: &str = "owned_unit_settings_revision";

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedPlacementCollection {
    pub schema_version: u32,
    pub revision: u64,
    pub parties: Vec<SavedPlacementParty>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlacementRevisions {
    pub party_revision: u64,
    pub owned_unit_settings_revision: u64,
}

#[derive(PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedPlacementParty {
    pub party_id: u32,
    pub party_name: String,
    pub formation_id: u32,
    pub members: Vec<SavedPlacementMember>,
}

#[derive(PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedPlacementMember {
    pub owned_instance_id: u64,
    pub character_id: u32,
    pub position_no: u8,
}

#[derive(serde::Serialize)]
pub struct ProjectedQuestParty {
    pub revision: u64,
    pub formation_id: u32,
    pub members: Vec<ProjectedQuestMember>,
}

#[derive(serde::Serialize)]
pub struct ProjectedQuestMember {
    #[serde(flatten)]
    pub body: super::party::Member,
    pub follower_character_ids: [u32; game_logic::follower::FOLLOWER_SLOT_COUNT],
}

impl ProjectedQuestMember {
    pub fn battle_stats(
        &self,
        sources: &Sources,
    ) -> Result<game_logic::model::PartyCharacterStatus, String> {
        const FOLLOWER_STAT_RATE: f32 = 0.1;
        let body = sources
            .characters
            .get(&self.body.character_id)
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

impl SavedPlacementCollection {
    pub fn parse(text: &str) -> Result<Self, String> {
        let value = crate::serialization::json::parse_value(text)?;
        Self::read(&value).map_err(str::to_owned)
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn has_valid_local_party_inputs(
        &self,
        party_id: u32,
        economy: &Value,
    ) -> Result<bool, &'static str> {
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings(economy)?;
        Ok(self.parties.iter().any(|party| {
            let mut base_ids = BTreeSet::new();
            party.party_id == party_id
                && !party.members.is_empty()
                && party.members.iter().all(|member| {
                    owned.get(&member.owned_instance_id) == Some(&member.character_id)
                        && base_ids.insert(base_character_id(member.character_id))
                        && settings[&member.owned_instance_id]
                            .follower_owned_instance_ids
                            .iter()
                            .all(|id| *id == 0 || owned.contains_key(id))
                })
        }))
    }

    pub fn verify_revisions(
        &self,
        economy: &Value,
        expected: &PlacementRevisions,
    ) -> Result<(), &'static str> {
        if expected.party_revision != self.revision
            || expected.owned_unit_settings_revision != owned_unit_settings_revision(economy)?
        {
            return Err(REVISION_CONFLICT);
        }
        Ok(())
    }

    /// Validate a placement-only edit against the same economy and collection used to start it.
    pub fn validate_changes(
        &self,
        previous: &Self,
        economy: &Value,
        sources: &Sources,
        expected: &PlacementRevisions,
    ) -> Result<(), String> {
        previous.verify_revisions(economy, expected)?;
        if previous.revision.checked_add(1) != Some(self.revision) {
            return Err(REVISION_CONFLICT.into());
        }
        let owned = owned_party_characters(economy)?;
        for (party, old) in self.parties.iter().zip(&previous.parties) {
            if party.members.len() > super::party::MAX_OWNED_QUEST_MEMBERS {
                return Err(super::party::OWNED_MEMBER_LIMIT_ERROR.into());
            }
            if party == old {
                continue;
            }
            let members = party
                .members
                .iter()
                .map(|member| {
                    if owned.get(&member.owned_instance_id) != Some(&member.character_id) {
                        return Err(
                            "Quest party references a character instance that is no longer owned",
                        );
                    }
                    Ok(super::party::Member {
                        character_id: member.character_id,
                        position_no: member.position_no,
                        ability_ids: [0; EQUIPMENT_SLOT_COUNT],
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            super::party::Snapshot {
                formation_id: party.formation_id,
                members,
            }
            .validate(sources)?;
        }
        Ok(())
    }

    pub fn project(
        &self,
        party_id: u32,
        economy: &Value,
        sources: &Sources,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<ProjectedQuestParty, String> {
        let party = self
            .parties
            .iter()
            .find(|party| party.party_id == party_id)
            .ok_or("Unknown saved Quest party")?;
        self.project_party(
            party,
            &owned_party_characters(economy)?,
            &read_owned_unit_settings(economy)?,
            sources,
            ranks,
        )
    }

    pub fn available_ids(
        &self,
        economy: &Value,
        sources: &Sources,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<Vec<u32>, String> {
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings(economy)?;
        Ok(self
            .parties
            .iter()
            .filter_map(|party| {
                self.project_party(party, &owned, &settings, sources, ranks)
                    .ok()
                    .map(|_| party.party_id)
            })
            .collect())
    }

    fn project_party(
        &self,
        party: &SavedPlacementParty,
        owned: &BTreeMap<u64, u32>,
        settings: &BTreeMap<u64, OwnedUnitSettings>,
        sources: &Sources,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<ProjectedQuestParty, String> {
        if party.members.len() > super::party::MAX_OWNED_QUEST_MEMBERS {
            return Err(super::party::OWNED_MEMBER_LIMIT_ERROR.into());
        }
        let mut bodies = Vec::with_capacity(party.members.len());
        let mut followers = Vec::with_capacity(party.members.len());
        for member in &party.members {
            if owned.get(&member.owned_instance_id) != Some(&member.character_id) {
                return Err(
                    "Quest party references a character instance that is no longer owned".into(),
                );
            }
            let equipment = &settings[&member.owned_instance_id];
            bodies.push(super::party::Member {
                character_id: member.character_id,
                position_no: member.position_no,
                ability_ids: equipment.quest_arena_ability_ids,
            });
            followers.push(project_followers(
                member.character_id,
                equipment,
                owned,
                sources,
                ranks,
            )?);
        }
        let snapshot = super::party::Snapshot {
            formation_id: party.formation_id,
            members: bodies,
        };
        snapshot.validate(sources)?;
        Ok(ProjectedQuestParty {
            revision: self.revision,
            formation_id: party.formation_id,
            members: snapshot
                .members
                .into_iter()
                .zip(followers)
                .map(|(body, follower_character_ids)| ProjectedQuestMember {
                    body,
                    follower_character_ids,
                })
                .collect(),
        })
    }

    pub fn follower_rank_ids(
        &self,
        party_id: Option<u32>,
        economy: &Value,
    ) -> Result<BTreeSet<u32>, String> {
        let settings = read_owned_unit_settings(economy)?;
        let mut instances = BTreeSet::new();
        for member in self
            .parties
            .iter()
            .filter(|party| party_id.is_none_or(|id| party.party_id == id))
            .flat_map(|party| &party.members)
        {
            let Some(settings) = settings.get(&member.owned_instance_id) else {
                continue;
            };
            let followers = &settings.follower_owned_instance_ids;
            if followers.iter().any(|id| *id != 0) {
                instances.insert(member.owned_instance_id);
                instances.extend(followers.iter().copied().filter(|id| *id != 0));
            }
        }
        let inventory = super::storage::owned_inventory(economy)?
            .as_array()
            .ok_or("Invalid Quest inventory")?;
        Ok(inventory
            .iter()
            .filter_map(|slot| {
                let id = slot["owned_instance_id"].as_u64()?;
                if !instances.contains(&id) {
                    return None;
                }
                let character = u32::try_from(slot["character_id"].as_u64()?).ok()?;
                Some(base_character_id(character))
            })
            .collect())
    }

    fn read(value: &Value) -> Result<Self, &'static str> {
        use crate::serialization::value::MAX_SAFE_INTEGER;
        const INVALID_PARTIES: &str = "不正なクエスト編成保存データです。";
        if value["schema_version"] != PLACEMENT_SCHEMA_VERSION {
            return Err(super::party::UNSUPPORTED_SCHEMA);
        }
        let collection =
            <Self as serde::Deserialize>::deserialize(value).map_err(|_| INVALID_PARTIES)?;
        if !(1..=MAX_REVISION).contains(&collection.revision)
            || collection.parties.len() != SAVED_PARTY_COUNT as usize
        {
            return Err(INVALID_PARTIES);
        }
        for (party, expected_id) in collection.parties.iter().zip(1..=SAVED_PARTY_COUNT) {
            let mut slots = super::placement::OccupiedSlots::default();
            let mut instances = BTreeSet::new();
            if party.party_id != expected_id
                || party
                    .party_name
                    .chars()
                    .nth(MAX_PARTY_NAME_SCALARS)
                    .is_some()
                || party.members.len() > super::party::MAX_OWNED_QUEST_MEMBERS
                || party.members.iter().any(|member| {
                    !(1..=MAX_SAFE_INTEGER).contains(&member.owned_instance_id)
                        || !instances.insert(member.owned_instance_id)
                        || !slots.insert(member.position_no)
                })
            {
                return Err(INVALID_PARTIES);
            }
        }
        Ok(collection)
    }
}

fn owned_party_characters(economy: &Value) -> Result<BTreeMap<u64, u32>, &'static str> {
    let inventory = super::storage::owned_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    Ok(inventory
        .iter()
        .filter_map(|slot| {
            let instance =
                crate::serialization::value::positive_safe_u64(&slot["owned_instance_id"])?;
            let id = u32::try_from(slot["character_id"].as_u64()?).ok()?;
            Some((instance, id))
        })
        .collect())
}

fn project_followers(
    body: u32,
    settings: &OwnedUnitSettings,
    owned: &BTreeMap<u64, u32>,
    sources: &Sources,
    ranks: &BTreeMap<u32, u8>,
) -> Result<[u32; game_logic::follower::FOLLOWER_SLOT_COUNT], &'static str> {
    const LOWER_RARITY_SLOT: usize = 1;
    let mut projected = [0; game_logic::follower::FOLLOWER_SLOT_COUNT];
    let mut bases = BTreeSet::from([base_character_id(body)]);
    for (slot, &instance) in settings.follower_owned_instance_ids.iter().enumerate() {
        if instance == 0 {
            continue;
        }
        let follower = *owned
            .get(&instance)
            .ok_or("Follower instance is no longer owned")?;
        let body_rank =
            official_rank(body, ranks).ok_or("Missing official rank for Quest member")?;
        let rank =
            official_rank(follower, ranks).ok_or("Missing official rank for Quest follower")?;
        if !sources.characters.contains_key(&follower)
            || !bases.insert(base_character_id(follower))
            || rank > body_rank
            || (slot == LOWER_RARITY_SLOT && rank == body_rank)
        {
            return Err("Invalid Quest follower assignment");
        }
        projected[slot] = follower;
    }
    Ok(projected)
}

pub fn owned_unit_settings_revision(economy: &Value) -> Result<u64, &'static str> {
    crate::serialization::value::positive_safe_u64(&economy[UNIT_SETTINGS_REVISION])
        .ok_or("所持個体の設定リビジョンが不正です。")
}

#[derive(Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedUnitSettings {
    pub quest_arena_ability_ids: [u32; EQUIPMENT_SLOT_COUNT],
    pub guild_battle_ability_ids: [u32; EQUIPMENT_SLOT_COUNT],
    pub follower_owned_instance_ids: [u64; EQUIPMENT_SLOT_COUNT],
}

pub fn owned_unit_settings(
    economy: &Value,
) -> Result<BTreeMap<u64, OwnedUnitSettings>, &'static str> {
    let settings = read_owned_unit_settings(economy)?;
    if settings.values().any(|unit| {
        unit.follower_owned_instance_ids
            .iter()
            .any(|id| *id != 0 && !settings.contains_key(id))
    }) {
        return Err(INVALID_UNIT_SETTINGS);
    }
    Ok(settings)
}

const INVALID_UNIT_SETTINGS: &str = "所持個体の設定データが不正です。";

fn read_owned_unit_settings(
    economy: &Value,
) -> Result<BTreeMap<u64, OwnedUnitSettings>, &'static str> {
    use crate::serialization::value::{MAX_SAFE_INTEGER, positive_safe_u64};
    owned_unit_settings_revision(economy)?;
    let inventory = super::storage::owned_inventory(economy)?
        .as_array()
        .ok_or(INVALID_UNIT_SETTINGS)?;
    let owned: BTreeSet<_> = inventory
        .iter()
        .filter_map(|slot| positive_safe_u64(&slot["owned_instance_id"]))
        .collect();
    let raw = economy["owned_unit_settings"]
        .as_object()
        .ok_or(INVALID_UNIT_SETTINGS)?;
    if raw.len() != owned.len() {
        return Err(INVALID_UNIT_SETTINGS);
    }
    let mut settings = BTreeMap::new();
    for instance in &owned {
        let value = raw
            .get(&instance.to_string())
            .ok_or(INVALID_UNIT_SETTINGS)?;
        let entry = <OwnedUnitSettings as serde::Deserialize>::deserialize(value)
            .map_err(|_| INVALID_UNIT_SETTINGS)?;
        if entry
            .follower_owned_instance_ids
            .iter()
            .any(|id| *id > MAX_SAFE_INTEGER)
        {
            return Err(INVALID_UNIT_SETTINGS);
        }
        settings.insert(*instance, entry);
    }
    Ok(settings)
}

fn official_rank(id: u32, ranks: &BTreeMap<u32, u8>) -> Option<Rarity> {
    ranks
        .get(&base_character_id(id))
        .and_then(|&rank| Rarity::try_from(u32::from(rank)).ok())
}
