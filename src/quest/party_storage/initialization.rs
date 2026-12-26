use super::super::{
    deletion, gacha_storage,
    progress::{OwnershipMode, ProgressStatus},
    storage,
};
use super::{
    INITIAL_MEMBER_COUNT, INVALID_UNIT_SETTINGS, MAX_REVISION, OwnedUnitSettings,
    PLACEMENT_SCHEMA_VERSION, SAVED_PARTY_COUNT, SavedPlacementCollection, UNIT_SETTINGS_REVISION,
    official_rank, owned_unit_settings,
};
use crate::assets::{character_source::base_character_id, game_assets::Sources};
use game_logic::model::Rarity;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const INITIAL_FORMATION_ID: u32 = 1;
const INITIAL_PARTY_REVISION: u64 = 1;
const INITIAL_UNIT_SETTINGS_REVISION: u64 = 1;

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
    use storage::InitialOwnership;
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
            storage::initial_state_for(&selected, InitialOwnership::FullComplete)?
        }
        OwnershipMode::Standard => storage::initial_state_for(sources, InitialOwnership::Standard)?,
        OwnershipMode::FullComplete => {
            storage::initial_state_for(sources, InitialOwnership::FullComplete)?
        }
    };
    if let Some(reset) = reset {
        continue_reset_identity(&mut economy, reset)?;
    }
    let party_payload = initial_quest_parties(sources, &economy, INITIAL_PARTY_REVISION)?;
    let inventory = storage::owned_inventory(&economy)?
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
    economy["story_part_unlocks"] = json!(super::super::progress::StoryPartUnlocks::initial(true));
    economy["loading_sprite_selection"] = reset.map_or(Value::Null, |state| {
        state["loading_sprite_selection"].clone()
    });
    economy["first_reward_eligibility_lost"] = reset.map_or(json!(false), |state| {
        state["first_reward_eligibility_lost"].clone()
    });
    economy["quest_helper"] = leader.clone();
    economy["leader"] = leader;
    ProgressStatus::from_economy(&economy)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

fn continue_reset_identity(economy: &mut Value, reset: &Value) -> Result<(), String> {
    deletion::validate_progress_reset(reset)?;
    let inventory = economy["owned_characters"]
        .as_array_mut()
        .ok_or("Invalid initial inventory")?;
    let count = inventory
        .iter()
        .filter(|slot| slot["character_id"] != 0)
        .count();
    let first = gacha_storage::owned_ids(
        reset,
        u32::try_from(count).map_err(|_| "Invalid initial inventory size")?,
    )?;
    economy["next_owned_instance_id"] = json!(reassign_owned_instance_ids(inventory, first)?);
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
    Ok(())
}

fn reassign_owned_instance_ids(inventory: &mut [Value], first: u64) -> Result<u64, &'static str> {
    let mut next = Some(first);
    for slot in inventory
        .iter_mut()
        .filter(|slot| slot["character_id"] != 0)
    {
        let id = next.ok_or("Owned instance IDs exhausted")?;
        slot["owned_instance_id"] = json!(id);
        next = gacha_storage::after_id(id);
    }
    Ok(next.unwrap_or(0))
}

/// Prepares the two data sets for a single durable all-ownership reset.
pub fn prepare_ownership_reset(
    economy: &Value,
    _placement_text: &str,
    sources: &Sources,
    ranks: &BTreeMap<u32, u8>,
) -> Result<InitialQuestEconomy, String> {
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
    let first_id = gacha_storage::owned_ids(economy, INITIAL_MEMBER_COUNT as u32)?;
    let mut replacement = storage::initial_state(sources)?;
    let inventory = replacement["owned_characters"]
        .as_array_mut()
        .ok_or("Invalid replacement inventory")?;
    let next_id = reassign_owned_instance_ids(inventory, first_id)?;
    let settings = default_unit_settings(inventory);
    let leader = initial_leader(sources, inventory, ranks)?;
    let mut economy = economy.clone();
    economy["owned_characters"] = replacement["owned_characters"].take();
    economy["next_owned_instance_id"] = json!(next_id);
    economy["inventory_revision"] = json!(inventory_revision + 1);
    economy["owned_unit_settings"] = settings;
    economy[UNIT_SETTINGS_REVISION] = json!(settings_revision + 1);
    economy["owned_sale_locks"] = json!({});
    economy["quest_helper"] = leader.clone();
    economy["leader"] = leader;
    let party_payload = initial_quest_parties(sources, &economy, INITIAL_PARTY_REVISION)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

pub fn prepare_placement_reset(
    economy: &Value,
    _placement_text: &str,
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
    let inventory = storage::economy_inventory(economy)?
        .as_array()
        .ok_or("Invalid Quest inventory")?;
    initial_leader(sources, inventory, ranks)?;
    let characters = sources
        .characters
        .values()
        .filter(|character| character.bp == 0)
        .map(|character| character.id)
        .collect();
    let economy = remove_duplicate_initial_characters(economy, &characters)?;
    // The confirmed deletion advances the deletion generation, invalidating old editor tokens.
    let party_payload = initial_quest_parties(sources, &economy, INITIAL_PARTY_REVISION)?;
    Ok(InitialQuestEconomy {
        economy,
        party_payload,
    })
}

pub(in crate::quest) fn remove_duplicate_initial_characters(
    economy: &Value,
    characters: &BTreeSet<u32>,
) -> Result<Value, &'static str> {
    Ok(
        remove_duplicate_initial_characters_if_any(economy, characters)?
            .unwrap_or_else(|| economy.clone()),
    )
}

fn remove_duplicate_initial_characters_if_any(
    economy: &Value,
    characters: &BTreeSet<u32>,
) -> Result<Option<Value>, &'static str> {
    let inventory = storage::economy_inventory(economy)?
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
        return Ok(None);
    }
    let settings = owned_unit_settings(economy)?;
    let progress = ProgressStatus::from_economy(economy)?;
    let leader = progress.leader.ok_or("Missing leader")?;
    let helper = progress.quest_helper.ok_or("Missing Quest helper")?;
    if duplicates.contains(&leader.owned_instance_id)
        || duplicates.contains(&helper.owned_instance_id)
        || settings.iter().any(|(instance, unit)| {
            !duplicates.contains(instance)
                && unit
                    .follower_owned_instance_ids
                    .iter()
                    .any(|id| duplicates.contains(id))
        })
    {
        return Err("重複した初期個体がリーダー・助っ人・従者に設定されています。");
    }
    storage::sale_locks::owned_sale_locks(economy, &economy["owned_characters"])?;
    let mut after = economy.clone();
    for (index, slot) in inventory.iter().enumerate() {
        let Some(instance) = slot["owned_instance_id"]
            .as_u64()
            .filter(|id| duplicates.contains(id))
        else {
            continue;
        };
        after["owned_characters"][index] = storage::empty_owned_slot();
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
    Ok(Some(after))
}

pub fn normalize_initial_inventory(
    sources: &Sources,
    economy: &Value,
    placement: Option<&str>,
) -> Result<Option<Value>, String> {
    let initial = sources
        .characters
        .values()
        .filter(|character| character.bp == 0)
        .map(|character| character.id)
        .collect();
    let Some(after) = remove_duplicate_initial_characters_if_any(economy, &initial)? else {
        return Ok(None);
    };
    if storage::pending(economy)?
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
    let placement =
        SavedPlacementCollection::parse(placement.ok_or("確定編成を確認できません。")?)?;
    let retained = storage::economy_inventory(&after)?
        .as_array()
        .ok_or("Invalid Quest inventory")?
        .iter()
        .filter_map(|slot| slot["owned_instance_id"].as_u64())
        .collect::<BTreeSet<_>>();
    if placement
        .parties
        .iter()
        .flat_map(|party| &party.members)
        .any(|member| !retained.contains(&member.owned_instance_id))
    {
        return Err("重複した初期個体が保存済み編成に設定されています。".into());
    }
    Ok(Some(after))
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
    let inventory = storage::owned_inventory(economy)?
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
    let members = json!(members);
    let parties: Vec<_> = (1..=SAVED_PARTY_COUNT)
        .map(|party_id| default_party(party_id, &members))
        .collect();
    Ok(json!({"schema_version":PLACEMENT_SCHEMA_VERSION,"revision":revision,"parties":parties}))
}

fn default_party(party_id: u32, members: &Value) -> Value {
    json!({"party_id":party_id,"party_name":"","formation_id":INITIAL_FORMATION_ID,"members":members})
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
    if kind != DefaultPartyJournal::PlacementReset && progress.quest_helper != Some(leader) {
        return Err(INVALID_JOURNAL);
    }
    let parties = payload["parties"]
        .as_array()
        .filter(|parties| parties.len() == SAVED_PARTY_COUNT as usize)
        .ok_or(INVALID_JOURNAL)?;
    let members = &parties[0]["members"];
    for (party, id) in parties.iter().zip(1..=SAVED_PARTY_COUNT) {
        if party != &default_party(id, members) {
            return Err(INVALID_JOURNAL);
        }
    }
    let members = members
        .as_array()
        .filter(|members| members.len() == INITIAL_MEMBER_COUNT)
        .ok_or(INVALID_JOURNAL)?;
    let inventory = storage::owned_inventory(economy)?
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
