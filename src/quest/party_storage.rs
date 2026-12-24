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
    InitialQuestEconomy, initial_quest_parties, normalize_initial_inventory,
    prepare_initial_quest_economy, prepare_initial_quest_economy_after_reset,
    prepare_ownership_reset, prepare_placement_reset, verify_initial_party_journal,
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

pub fn cycle_party(ids: &[u32], current: u32, direction: i32) -> Option<u32> {
    let index = ids.iter().position(|&id| id == current)?;
    // The next zero-based index is (index + direction) modulo the number of parties.
    match direction {
        -1 => Some(
            index
                .checked_sub(1)
                .map_or(ids[ids.len() - 1], |previous| ids[previous]),
        ),
        1 => Some(ids.get(index + 1).copied().unwrap_or(ids[0])),
        _ => None,
    }
}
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
    pub members: Vec<super::party::Member>,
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
        let settings = read_owned_unit_settings_for(economy, &owned)?;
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
                        follower_character_ids: Default::default(),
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
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings_for(economy, &owned)?;
        self.project_party(party, &owned, &settings, sources, ranks)
    }

    pub fn available_ids(
        &self,
        economy: &Value,
        sources: &Sources,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<Vec<u32>, String> {
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings_for(economy, &owned)?;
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
                follower_character_ids: project_followers(
                    member.character_id,
                    equipment,
                    owned,
                    sources,
                    ranks,
                )?,
            });
        }
        let snapshot = super::party::Snapshot {
            formation_id: party.formation_id,
            members: bodies,
        };
        snapshot.validate(sources)?;
        Ok(ProjectedQuestParty {
            revision: self.revision,
            formation_id: party.formation_id,
            members: snapshot.members,
        })
    }

    pub fn follower_rank_ids(
        &self,
        party_id: Option<u32>,
        economy: &Value,
    ) -> Result<BTreeSet<u32>, String> {
        owned_unit_settings_revision(economy)?;
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings_for(economy, &owned)?;
        let mut instances = BTreeSet::new();
        let selected: BTreeSet<_> = match party_id {
            Some(id) => self
                .parties
                .iter()
                .filter(|party| party.party_id == id)
                .flat_map(|party| party.members.iter().map(|member| member.owned_instance_id))
                .collect(),
            None => owned.keys().copied().collect(),
        };
        for instance in selected {
            let Some(settings) = settings.get(&instance) else {
                continue;
            };
            let followers = &settings.follower_owned_instance_ids;
            if followers.iter().any(|id| *id != 0) {
                instances.insert(instance);
                instances.extend(followers.iter().copied().filter(|id| *id != 0));
            }
        }
        Ok(instances
            .iter()
            .filter_map(|id| owned.get(id).copied().map(base_character_id))
            .collect())
    }

    pub fn summary_followers(
        economy: &Value,
        sources: &Sources,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<BTreeMap<u64, [u32; game_logic::follower::FOLLOWER_SLOT_COUNT]>, String> {
        let owned = owned_party_characters(economy)?;
        let settings = read_owned_unit_settings_for(economy, &owned)?;
        Ok(owned
            .iter()
            .filter_map(|(&instance, &body)| {
                project_followers(body, &settings[&instance], &owned, sources, ranks)
                    .ok()
                    .map(|followers| (instance, followers))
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
    let mut projected = [0; game_logic::follower::FOLLOWER_SLOT_COUNT];
    let mut bases = BTreeSet::from([base_character_id(body)]);
    for (slot, &instance) in settings.follower_owned_instance_ids.iter().enumerate() {
        if instance == 0 {
            continue;
        }
        let follower = *owned
            .get(&instance)
            .ok_or("Follower instance is no longer owned")?;
        if !sources.characters.contains_key(&follower) || !bases.insert(base_character_id(follower))
        {
            return Err("Invalid Quest follower assignment");
        }
        validate_follower_rank(body, follower, slot, ranks)?;
        projected[slot] = follower;
    }
    Ok(projected)
}

pub(super) fn validate_follower_rank(
    body: u32,
    follower: u32,
    slot: usize,
    ranks: &BTreeMap<u32, u8>,
) -> Result<(), &'static str> {
    const LOWER_RARITY_SLOT: usize = 1;
    let body_rank = official_rank(body, ranks).ok_or("Missing official rank for Quest member")?;
    let rank = official_rank(follower, ranks).ok_or("Missing official rank for Quest follower")?;
    if rank > body_rank || (slot == LOWER_RARITY_SLOT && rank == body_rank) {
        return Err("Invalid Quest follower assignment");
    }
    Ok(())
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

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FollowerSelection {
    pub body: super::progress::OwnedCharacterReference,
    pub followers: [Option<super::progress::OwnedCharacterReference>;
        game_logic::follower::FOLLOWER_SLOT_COUNT],
    pub inventory_revision: u64,
    pub owned_unit_settings_revision: u64,
}

pub fn prepare_owned_followers(
    economy: &Value,
    selection: &FollowerSelection,
    sources: &Sources,
    ranks: &BTreeMap<u32, u8>,
) -> Result<Value, String> {
    use serde_json::json;
    if super::progress::ProgressStatus::from_economy(economy)?
        .ownership_mode
        .is_none()
        || super::storage::pending(economy)?
        || [
            "quest_entry_pending",
            "story_viewing_pending",
            "quest_party_edit_pending",
            "story_defeat_decline_pending",
            "initial_party_pending",
        ]
        .iter()
        .any(|key| !economy[*key].is_null())
    {
        return Err("進行中の操作を完了してください。".into());
    }
    if economy["inventory_revision"].as_u64() != Some(selection.inventory_revision)
        || owned_unit_settings_revision(economy)? != selection.owned_unit_settings_revision
    {
        return Err(REVISION_CONFLICT.into());
    }
    super::storage::economy_inventory(economy)?;
    let owned = owned_party_characters(economy)?;
    let mut settings = owned_unit_settings(economy)?;
    let resolve = |reference: super::progress::OwnedCharacterReference| {
        if owned.get(&reference.owned_instance_id) != Some(&reference.character_id)
            || !sources.characters.contains_key(&reference.character_id)
        {
            return Err("従者設定の所持個体を確認できません。");
        }
        Ok(reference.owned_instance_id)
    };
    let body = resolve(selection.body)?;
    let mut slots = [0; game_logic::follower::FOLLOWER_SLOT_COUNT];
    for (slot, reference) in slots.iter_mut().zip(selection.followers) {
        if let Some(reference) = reference {
            *slot = resolve(reference)?;
        }
    }
    let current = settings.get_mut(&body).ok_or(INVALID_UNIT_SETTINGS)?;
    let changed = current.follower_owned_instance_ids != slots;
    current.follower_owned_instance_ids = slots;
    let mut base_ranks = BTreeMap::new();
    for (&id, &rank) in ranks {
        if Rarity::try_from(u32::from(rank)).is_err()
            || base_ranks
                .insert(base_character_id(id), rank)
                .is_some_and(|old| old != rank)
        {
            return Err("従者設定の正式rankが一致しません。".into());
        }
    }
    project_followers(
        selection.body.character_id,
        current,
        &owned,
        sources,
        &base_ranks,
    )?;
    if !changed {
        return Ok(
            json!({"state":null,"owned_unit_settings_revision":selection.owned_unit_settings_revision}),
        );
    }
    let revision =
        crate::serialization::value::incrementable_safe_u64(&economy[UNIT_SETTINGS_REVISION])
            .ok_or("保存世代の上限です。")?
            + 1;
    let mut state = economy.clone();
    state["owned_unit_settings"][body.to_string()] = json!(current);
    state[UNIT_SETTINGS_REVISION] = json!(revision);
    Ok(json!({"state":state,"owned_unit_settings_revision":revision}))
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
    owned_unit_settings_revision(economy)?;
    let owned = owned_party_characters(economy)?;
    read_owned_unit_settings_for(economy, &owned)
}

fn read_owned_unit_settings_for(
    economy: &Value,
    owned: &BTreeMap<u64, u32>,
) -> Result<BTreeMap<u64, OwnedUnitSettings>, &'static str> {
    use crate::serialization::value::MAX_SAFE_INTEGER;
    owned_unit_settings_revision(economy)?;
    let raw = economy["owned_unit_settings"]
        .as_object()
        .ok_or(INVALID_UNIT_SETTINGS)?;
    if raw.len() != owned.len() {
        return Err(INVALID_UNIT_SETTINGS);
    }
    let mut settings = BTreeMap::new();
    for instance in owned.keys() {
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
