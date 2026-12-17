use super::party::MAX_REVISION;
use super::progress::{OwnershipMode, ProgressStatus};
use crate::assets::{character_source::base_character_id, game_assets::Sources};
use game_logic::model::Rarity;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const REVISION_CONFLICT: &str = "編成の保存状態が変更されています。";

const INITIAL_FORMATION_ID: u32 = 1;
pub(super) const INITIAL_MEMBER_COUNT: usize = 3;
pub(super) const SAVED_PARTY_COUNT: u32 = 8;
pub(crate) const PLACEMENT_SCHEMA_VERSION: u32 = 6;
const INITIAL_PARTY_REVISION: u64 = 1;
const MAX_PARTY_NAME_SCALARS: usize = 8;
const EQUIPMENT_SLOT_COUNT: usize = 2;
const INITIAL_UNIT_SETTINGS_REVISION: u64 = 1;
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
                || party.members.len() > game_logic::formation::MAX_PARTY_SIZE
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

/// Both values must be journaled together before the party payload is copied to OPFS.
#[derive(serde::Serialize)]
pub struct InitialQuestEconomy {
    pub economy: Value,
    pub party_payload: Value,
}

impl InitialQuestEconomy {
    pub fn verify_party_readback(&self, text: &str) -> Result<(), String> {
        let actual = crate::serialization::json::parse_value(text)?;
        if actual != self.party_payload {
            return Err("初期クエスト編成の保存内容が確定した編成と一致しません。".into());
        }
        Ok(())
    }
}

/// Prepare a new Origin's economy after first-connection checks and explicit mode selection.
/// Existing progress and its irreversible reward eligibility require the reset contract.
pub fn prepare_initial_quest_economy(
    sources: &Sources,
    mode: OwnershipMode,
    ranks: &BTreeMap<u32, u8>,
) -> Result<InitialQuestEconomy, String> {
    prepare_initial_quest_economy_after_reset(sources, mode, ranks, None)
}

pub fn prepare_initial_quest_economy_after_reset(
    sources: &Sources,
    mode: OwnershipMode,
    ranks: &BTreeMap<u32, u8>,
    reset: Option<&Value>,
) -> Result<InitialQuestEconomy, String> {
    use super::storage::InitialOwnership;
    let mut economy = match mode {
        OwnershipMode::UrSsrComplete => {
            let mut selected = Sources {
                items: sources.items.clone(),
                ..Sources::default()
            };
            for (&id, character) in &sources.characters {
                let rank = official_rank(id, ranks).ok_or(
                    "All Character ranks must be resolved for UR and SSR complete ownership",
                )?;
                if character.bp == 0 || matches!(rank, Rarity::Ur | Rarity::Ssr) {
                    selected.characters.insert(id, character.clone());
                }
            }
            super::storage::initial_state_for(&selected, InitialOwnership::FullComplete)?
        }
        OwnershipMode::Standard => {
            super::storage::initial_state_for(sources, InitialOwnership::Standard)?
        }
        OwnershipMode::FullComplete => {
            super::storage::initial_state_for(sources, InitialOwnership::FullComplete)?
        }
    };
    if let Some(reset) = reset {
        super::deletion::validate_progress_reset(reset)?;
        let inventory = economy["owned_characters"]
            .as_array_mut()
            .ok_or("Invalid initial inventory")?;
        let count = inventory
            .iter()
            .filter(|slot| slot["character_id"] != 0)
            .count();
        let first = super::gacha_storage::owned_ids(
            reset,
            u32::try_from(count).map_err(|_| "Invalid initial inventory size")?,
        )?;
        let mut next = Some(first);
        for slot in inventory
            .iter_mut()
            .filter(|slot| slot["character_id"] != 0)
        {
            let id = next.ok_or("Owned instance IDs exhausted")?;
            slot["owned_instance_id"] = json!(id);
            next = super::gacha_storage::after_id(id);
        }
        economy["next_owned_instance_id"] = json!(next.unwrap_or(0));
        for key in [
            "next_run_id",
            "next_gacha_operation_id",
            "last_gacha_time_us",
            "applied_runs",
        ] {
            economy[key] = reset[key].clone();
        }
        for key in ["offline_balance_revision", "inventory_revision"] {
            economy[key] = json!(
                crate::serialization::value::incrementable_safe_u64(&reset[key])
                    .ok_or("Economy revision exhausted")?
                    + 1
            );
        }
    }
    let party_payload = initial_quest_parties(sources, &economy, INITIAL_PARTY_REVISION)?;
    let inventory = super::storage::owned_inventory(&economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    let settings = default_unit_settings(inventory);
    let leader = initial_leader(sources, inventory, ranks)?;
    economy["owned_unit_settings"] = settings;
    economy[UNIT_SETTINGS_REVISION] = match reset {
        Some(reset) => json!(
            crate::serialization::value::incrementable_safe_u64(&reset[UNIT_SETTINGS_REVISION])
                .ok_or("Owned unit settings revision exhausted")?
                + 1
        ),
        None => json!(INITIAL_UNIT_SETTINGS_REVISION),
    };
    economy["progress_initialized"] = json!(true);
    economy["ownership_mode"] = json!(mode);
    economy["story_unlock_all"] = json!(false);
    economy["first_reward_eligibility_lost"] = reset.map_or(json!(false), |state| {
        state["first_reward_eligibility_lost"].clone()
    });
    economy["leader"] = leader;
    ProgressStatus::from_economy(&economy)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

/// Prepares the two data sets for a single durable all-ownership reset.
pub fn prepare_ownership_reset(
    economy: &Value,
    placement_text: &str,
    sources: &Sources,
    ranks: &BTreeMap<u32, u8>,
) -> Result<InitialQuestEconomy, String> {
    use super::{gacha_storage, storage};
    use crate::serialization::value::incrementable_safe_u64;

    if economy.get("initial_party_pending").is_some() {
        return Err("初期編成の保存を復旧してから所持を初期化してください。".into());
    }
    if ProgressStatus::from_economy(economy)?
        .ownership_mode
        .is_none()
    {
        return Err("Offline ownership mode is not initialized".into());
    }
    storage::economy_inventory(economy)?;
    owned_unit_settings(economy)?;
    let inventory_revision = incrementable_safe_u64(&economy["inventory_revision"])
        .ok_or("Inventory revision exhausted")?;
    let settings_revision = incrementable_safe_u64(&economy[UNIT_SETTINGS_REVISION])
        .ok_or("Owned unit settings revision exhausted")?;
    let next_revision = reset_party_revision(placement_text)?;
    let first_id = gacha_storage::owned_ids(economy, INITIAL_MEMBER_COUNT as u32)?;
    let mut replacement = storage::initial_state(sources)?;
    let inventory = replacement["owned_characters"]
        .as_array_mut()
        .ok_or("Invalid replacement inventory")?;
    let occupied = inventory
        .iter_mut()
        .filter(|slot| slot["character_id"] != 0);
    let mut next_id = Some(first_id);
    for slot in occupied {
        let id = next_id.ok_or("Owned instance IDs exhausted")?;
        slot["owned_instance_id"] = json!(id);
        next_id = gacha_storage::after_id(id);
    }
    let settings = default_unit_settings(inventory);
    let leader = initial_leader(sources, inventory, ranks)?;
    let mut economy = economy.clone();
    economy["owned_characters"] = replacement["owned_characters"].take();
    economy["next_owned_instance_id"] = json!(next_id.unwrap_or(0));
    economy["inventory_revision"] = json!(inventory_revision + 1);
    economy["owned_unit_settings"] = settings;
    economy[UNIT_SETTINGS_REVISION] = json!(settings_revision + 1);
    economy["owned_sale_locks"] = json!({});
    economy["leader"] = leader;
    let party_payload = initial_quest_parties(sources, &economy, next_revision)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

pub fn prepare_placement_reset(
    economy: &Value,
    placement_text: &str,
    sources: &Sources,
    ranks: &BTreeMap<u32, u8>,
) -> Result<InitialQuestEconomy, String> {
    if economy.get("initial_party_pending").is_some()
        || ProgressStatus::from_economy(economy)?
            .ownership_mode
            .is_none()
    {
        return Err("初回準備の完了後に編成を初期化してください。".into());
    }
    let inventory = super::storage::economy_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    initial_leader(sources, inventory, ranks)?;
    let next_revision = reset_party_revision(placement_text)?;
    let characters = sources
        .characters
        .values()
        .filter(|character| character.bp == 0)
        .map(|character| character.id)
        .collect();
    let economy = remove_duplicate_initial_characters(economy, &characters)?;
    let party_payload = initial_quest_parties(sources, &economy, next_revision)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

fn reset_party_revision(text: &str) -> Result<u64, &'static str> {
    match SavedPlacementCollection::parse(text) {
        Ok(placement) => Ok(revision(&json!(placement.revision))? + 1),
        // An explicit deletion advances the deletion generation, invalidating old editors.
        Err(_) => Ok(INITIAL_PARTY_REVISION),
    }
}

pub(super) fn remove_duplicate_initial_characters(
    economy: &Value,
    characters: &BTreeSet<u32>,
) -> Result<Value, &'static str> {
    let inventory = super::storage::economy_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    let mut instances = BTreeMap::new();
    let mut duplicates = BTreeSet::new();
    for slot in inventory {
        let Some(character) = slot["character_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| characters.contains(id))
        else {
            continue;
        };
        let instance = slot["owned_instance_id"]
            .as_u64()
            .ok_or("Invalid owned instance")?;
        if let Some(earliest) = instances.get_mut(&character) {
            // Owned instance IDs are allocated monotonically, including across resets.
            duplicates.insert(instance.max(*earliest));
            *earliest = instance.min(*earliest);
        } else {
            instances.insert(character, instance);
        }
    }
    if duplicates.is_empty() {
        return Ok(economy.clone());
    }
    let settings = owned_unit_settings(economy)?;
    let leader = ProgressStatus::from_economy(economy)?
        .leader
        .ok_or("Missing leader")?;
    if duplicates.contains(&leader.owned_instance_id)
        || settings.iter().any(|(instance, unit)| {
            !duplicates.contains(instance)
                && unit
                    .follower_owned_instance_ids
                    .iter()
                    .any(|id| duplicates.contains(id))
        })
    {
        return Err("重複した初期個体がリーダーまたは従者に設定されています。");
    }
    super::storage::sale_locks::owned_sale_locks(economy, &economy["owned_characters"])?;
    let mut after = economy.clone();
    for (index, slot) in inventory.iter().enumerate() {
        let Some(instance) = slot["owned_instance_id"]
            .as_u64()
            .filter(|id| duplicates.contains(id))
        else {
            continue;
        };
        after["owned_characters"][index] = super::storage::empty_owned_slot();
        after["owned_unit_settings"]
            .as_object_mut()
            .ok_or(INVALID_UNIT_SETTINGS)?
            .remove(&instance.to_string());
        after["owned_sale_locks"]
            .as_object_mut()
            .ok_or("Invalid owned sale locks")?
            .remove(&instance.to_string());
    }
    for key in ["inventory_revision", UNIT_SETTINGS_REVISION] {
        after[key] = json!(
            crate::serialization::value::incrementable_safe_u64(&economy[key])
                .ok_or("保存世代の上限です。")?
                + 1
        );
    }
    Ok(after)
}

fn default_unit_settings(inventory: &[Value]) -> Value {
    let unequipped = json!(OwnedUnitSettings::default());
    Value::Object(
        inventory
            .iter()
            .filter_map(|slot| slot["owned_instance_id"].as_u64().filter(|&id| id > 0))
            .map(|id| (id.to_string(), unequipped.clone()))
            .collect(),
    )
}

fn official_rank(id: u32, ranks: &BTreeMap<u32, u8>) -> Option<Rarity> {
    ranks
        .get(&base_character_id(id))
        .and_then(|&rank| Rarity::try_from(u32::from(rank)).ok())
}

fn initial_leader(
    sources: &Sources,
    inventory: &[Value],
    ranks: &BTreeMap<u32, u8>,
) -> Result<Value, String> {
    let mut eligible = BTreeMap::new();
    for (&id, character) in sources
        .characters
        .iter()
        .filter(|(_, character)| character.bp == 0)
    {
        let rank = official_rank(id, ranks)
            .ok_or("Missing official rank for a default Quest Character")?;
        if eligible.insert(rank, character.id).is_some() {
            return Err("Invalid ranks for the default Quest Characters".into());
        }
    }
    if eligible
        .keys()
        .copied()
        .ne([Rarity::R, Rarity::Sr, Rarity::Ssr])
    {
        return Err(
            "Default Quest Characters must have RARE, SUPER RARE and SUPER SUPER RARE ranks".into(),
        );
    }
    let character_id = eligible[&Rarity::R];
    let slot = inventory
        .iter()
        .find(|slot| slot["character_id"].as_u64() == Some(u64::from(character_id)))
        .ok_or("Missing owned initial leader")?;
    Ok(json!({"owned_instance_id":slot["owned_instance_id"],"character_id":character_id}))
}

pub fn initial_quest_parties(
    sources: &Sources,
    economy: &Value,
    revision: u64,
) -> Result<Value, String> {
    if !(1..=MAX_REVISION).contains(&revision) {
        return Err("Invalid Quest party collection revision".into());
    }
    let formation = sources
        .formations
        .get(&INITIAL_FORMATION_ID)
        .ok_or("Missing default Quest Formation")?;
    let positions: Vec<_> = formation
        .positions
        .keys()
        .copied()
        .take(INITIAL_MEMBER_COUNT)
        .collect();
    if positions.len() != INITIAL_MEMBER_COUNT {
        return Err("Default Quest Formation has too few available positions".into());
    }
    let characters: BTreeSet<_> = sources
        .characters
        .iter()
        .filter(|(_, master)| master.bp == 0)
        .map(|(&id, _)| id)
        .collect();
    if characters.len() != INITIAL_MEMBER_COUNT
        || characters
            .iter()
            .copied()
            .map(base_character_id)
            .collect::<BTreeSet<_>>()
            .len()
            != INITIAL_MEMBER_COUNT
    {
        return Err("Invalid default Quest Character set".into());
    }
    let inventory = super::storage::owned_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    let mut instances = BTreeMap::new();
    for slot in inventory {
        let Some(id) = slot["character_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| characters.contains(id))
        else {
            continue;
        };
        let instance = slot["owned_instance_id"]
            .as_u64()
            .ok_or("Invalid owned instance")?;
        if instances.insert(id, instance).is_some() {
            return Err("Duplicate default Quest Character instance".into());
        }
    }
    if instances.len() != INITIAL_MEMBER_COUNT {
        return Err("Missing owned default Quest Character".into());
    }
    let members: Vec<_> = instances.into_iter().zip(positions).map(
        |((character_id, owned_instance_id), position_no)| {
            json!({"owned_instance_id":owned_instance_id,"character_id":character_id,"position_no":position_no})
        },
    ).collect();
    let parties: Vec<_> = (1..=SAVED_PARTY_COUNT).map(|party_id|
        json!({"party_id":party_id,"party_name":"","formation_id":INITIAL_FORMATION_ID,"members":members})
    ).collect();
    Ok(json!({"schema_version":PLACEMENT_SCHEMA_VERSION,"revision":revision,"parties":parties}))
}

pub fn verify_initial_party_journal(economy: &Value, payload: &Value) -> Result<(), &'static str> {
    verify_default_party_journal(economy, payload, DefaultPartyJournal::Initial)
}

pub(crate) fn verify_ownership_reset_party_journal(
    economy: &Value,
    payload: &Value,
) -> Result<(), &'static str> {
    verify_default_party_journal(economy, payload, DefaultPartyJournal::OwnershipReset)
}

pub(crate) fn verify_placement_reset_party_journal(
    economy: &Value,
    payload: &Value,
) -> Result<(), &'static str> {
    verify_default_party_journal(economy, payload, DefaultPartyJournal::PlacementReset)
}

#[derive(PartialEq, Eq)]
enum DefaultPartyJournal {
    Initial,
    OwnershipReset,
    PlacementReset,
}

fn verify_default_party_journal(
    economy: &Value,
    payload: &Value,
    kind: DefaultPartyJournal,
) -> Result<(), &'static str> {
    const INVALID_JOURNAL: &str = "初期クエスト編成の復旧データが破損しています。";
    let progress = ProgressStatus::from_economy(economy)?;
    if kind != DefaultPartyJournal::PlacementReset {
        let settings = owned_unit_settings(economy)?;
        let default_settings = OwnedUnitSettings::default();
        if (kind == DefaultPartyJournal::Initial
            && settings.contains_key(&1)
            && economy[UNIT_SETTINGS_REVISION] != INITIAL_UNIT_SETTINGS_REVISION)
            || settings.values().any(|entry| *entry != default_settings)
        {
            return Err(INVALID_JOURNAL);
        }
    }
    SavedPlacementCollection::read(payload)?;
    if payload.as_object().is_none_or(|root| root.len() != 3)
        || payload["schema_version"] != PLACEMENT_SCHEMA_VERSION
        || (kind == DefaultPartyJournal::Initial && payload["revision"] != INITIAL_PARTY_REVISION)
    {
        return Err(INVALID_JOURNAL);
    }
    let leader = progress.leader.ok_or(INVALID_JOURNAL)?;
    let parties = payload["parties"]
        .as_array()
        .filter(|parties| parties.len() == SAVED_PARTY_COUNT as usize)
        .ok_or(INVALID_JOURNAL)?;
    let members = &parties[0]["members"];
    for (party, id) in parties.iter().zip(1..=SAVED_PARTY_COUNT) {
        if party
            != &json!({"party_id":id,"party_name":"","formation_id":INITIAL_FORMATION_ID,"members":members})
        {
            return Err(INVALID_JOURNAL);
        }
    }
    let members = members
        .as_array()
        .filter(|members| members.len() == INITIAL_MEMBER_COUNT)
        .ok_or(INVALID_JOURNAL)?;
    let inventory = super::storage::owned_inventory(economy)?
        .as_array()
        .ok_or(INVALID_JOURNAL)?;
    if (kind == DefaultPartyJournal::OwnershipReset
        || (kind == DefaultPartyJournal::Initial
            && progress.ownership_mode == Some(OwnershipMode::Standard)))
        && inventory
            .iter()
            .filter(|slot| slot["owned_instance_id"] != 0)
            .count()
            != INITIAL_MEMBER_COUNT
    {
        return Err(INVALID_JOURNAL);
    }
    let mut bases = BTreeSet::new();
    let mut previous = None;
    for member in members {
        let id = member["character_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or(INVALID_JOURNAL)?;
        let position = member["position_no"]
            .as_u64()
            .and_then(|position| u8::try_from(position).ok())
            .ok_or(INVALID_JOURNAL)?;
        if member.as_object().is_none_or(|entry| entry.len() != 3)
            || id == 0
            || previous
                .is_some_and(|(last_id, last_position)| id <= last_id || position <= last_position)
            || !bases.insert(base_character_id(id))
            || !inventory.iter().any(|slot| {
                slot["character_id"] == id
                    && slot["owned_instance_id"] == member["owned_instance_id"]
            })
        {
            return Err(INVALID_JOURNAL);
        }
        previous = Some((id, position));
    }
    if kind != DefaultPartyJournal::PlacementReset
        && !members.iter().any(|member| {
            member["character_id"] == leader.character_id
                && member["owned_instance_id"] == leader.owned_instance_id
        })
    {
        return Err(INVALID_JOURNAL);
    }
    Ok(())
}

pub(crate) const LAST_PARTY_MEMBER: &str = "パーティの最後の1体は解除できません。";

pub fn edit_members(input: &str) -> Result<Value, String> {
    let (mut party, action, positions): (Draft, Edit, Vec<u8>) =
        serde_json::from_str(input).map_err(|error| error.to_string())?;
    let member_at = |position| {
        party
            .members
            .iter()
            .position(|member| member.position_no == position)
            .ok_or("対象のメンバーがいません。")
    };
    match action {
        Edit::Formation { id } => {
            party.formation_id = Some(id);
        }
        Edit::Add {
            position,
            character,
            instance,
        } => {
            if !positions.contains(&position) {
                return Err("配置可能な位置を選んでください。".into());
            }
            let member = DraftMember {
                character_id: character,
                owned_instance_id: instance,
                position_no: position,
                ability_ids: [0, 0],
            };
            if let Ok(index) = member_at(position) {
                if party.members[index].character_id == character
                    && party.members[index].owned_instance_id == instance
                {
                    return serde_json::to_value(party).map_err(|error| error.to_string());
                }
                party.members[index] = member;
            } else {
                party.members.push(member);
            }
            validate_draft(&party.members)?;
        }
        Edit::Remove { position } => {
            let index = member_at(position)?;
            if party.members.len() == 1 {
                return Err(LAST_PARTY_MEMBER.into());
            }
            party.members.remove(index);
        }
        Edit::Move { from, to } => {
            if !positions.contains(&from) || !positions.contains(&to) {
                return Err("移動可能な位置を選んでください。".into());
            }
            let index = member_at(from)?;
            let occupied = member_at(to).ok();
            party.members[index].position_no = to;
            if let Some(other) = occupied {
                party.members[other].position_no = from;
            }
        }
        Edit::Equip {
            position,
            slot,
            ability,
        } => {
            if !positions.contains(&position) {
                return Err("この位置のメンバーは解除のみ可能です。".into());
            }
            let index = member_at(position)?;
            *party.members[index]
                .ability_ids
                .get_mut(slot)
                .ok_or("無効なAbility枠です。")? = ability;
            validate_draft(&party.members)?;
        }
    }
    serde_json::to_value(party).map_err(|error| error.to_string())
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Draft {
    formation_id: Option<u32>,
    members: Vec<DraftMember>,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct DraftMember {
    #[serde(skip_serializing_if = "Option::is_none")]
    owned_instance_id: Option<u64>,
    character_id: u32,
    position_no: u8,
    ability_ids: [u32; 2],
}

fn validate_draft(members: &[DraftMember]) -> Result<(), String> {
    let members = members
        .iter()
        .map(|member| super::party::Member {
            character_id: member.character_id,
            position_no: member.position_no,
            ability_ids: member.ability_ids,
        })
        .collect::<Vec<_>>();
    super::party::validate_member_structure(&members)
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Edit {
    Formation {
        id: u32,
    },
    Add {
        position: u8,
        character: u32,
        instance: Option<u64>,
    },
    Remove {
        position: u8,
    },
    Move {
        from: u8,
        to: u8,
    },
    Equip {
        position: u8,
        slot: usize,
        ability: u32,
    },
}

pub fn revision(value: &Value) -> Result<u64, &'static str> {
    value
        .as_u64()
        .filter(|v| *v < MAX_REVISION)
        .ok_or("編成Revisionが不正です。")
}
pub fn candidate(current: &Value, edited: &Value, expected: &Value) -> Result<Value, &'static str> {
    let expected = revision(expected)?;
    if current.is_null() {
        if expected != 0 {
            return Err(REVISION_CONFLICT);
        }
    } else if current["revision"].as_u64() != Some(expected) {
        return Err(REVISION_CONFLICT);
    }
    let mut result = edited
        .as_object()
        .cloned()
        .ok_or("編成データが不正です。")?;
    result.insert("schema_version".into(), json!(3));
    // Each committed edit increments revision by exactly one; a new party starts at one.
    result.insert("revision".into(), json!(expected + 1));
    Ok(Value::Object(result))
}
