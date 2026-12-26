use super::Catalog;
use crate::assets::{character_source, offline_item_source};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn add_card_marks(
    state: &Value,
    rows: &mut [Value],
    placement: Option<&str>,
) -> Result<(), String> {
    let inventory = crate::quest::storage::economy_inventory(state)?;
    let locks = crate::quest::storage::owned_sale_locks(state, inventory)?;
    let progress = crate::quest::progress::ProgressStatus::from_economy(state)?;
    let settings = crate::quest::party_storage::owned_unit_settings(state)?;
    let quest = placement
        .map(crate::quest::party_storage::SavedPlacementCollection::parse)
        .transpose()?;
    let quest_members = quest.map(|collection| {
        collection
            .parties
            .into_iter()
            .flat_map(|party| party.members)
            .map(|member| (member.owned_instance_id, member.character_id))
            .collect::<BTreeSet<_>>()
    });
    let followers: BTreeSet<_> = settings
        .values()
        .flat_map(|unit| unit.follower_owned_instance_ids)
        .filter(|id| *id != 0)
        .collect();
    for row in rows {
        let instance = row["owned_instance_id"]
            .as_u64()
            .ok_or("Invalid owned instance ID")?;
        let character = row["character_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or("Invalid Character ID")?;
        let is_follower = followers.contains(&instance);
        let count = settings
            .get(&instance)
            .map(|unit| {
                unit.follower_owned_instance_ids
                    .iter()
                    .filter(|id| **id != 0)
                    .count()
            })
            .unwrap_or(0);
        let matches = |reference: crate::quest::progress::OwnedCharacterReference| {
            reference.owned_instance_id == instance && reference.character_id == character
        };
        let quest_setting = quest_members
            .as_ref()
            .map(|members| members.contains(&(instance, character)));
        row["card_marks"] = json!({
            "leader": progress.leader.is_some_and(matches),
            "helper": progress.quest_helper.is_some_and(matches),
            "lock": locks.contains_key(&instance.to_string()),
            "quest_setting": quest_setting,
            "is_follower": is_follower,
            "follower_count_1": !is_follower && count == 1,
            "follower_count_2": !is_follower && count == 2,
            "guild_setting": null,
            "arena_setting": null,
        });
    }
    Ok(())
}

impl Catalog {
    pub fn prepare_owned_followers(
        &self,
        state: &Value,
        selection: &crate::quest::party_storage::FollowerSelection,
        ranks: &BTreeMap<u32, u8>,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or("Validated masters are unavailable")?;
        crate::quest::party_storage::prepare_owned_followers(state, selection, sources, ranks)
    }
    pub fn normalize_initial_inventory(
        &self,
        economy: &Value,
        placement: Option<&str>,
    ) -> Result<Value, String> {
        let Some(sources) = self.candidate.as_ref().filter(|_| self.party_ready) else {
            return Ok(Value::Null);
        };
        Ok(
            crate::quest::party_storage::normalize_initial_inventory(sources, economy, placement)?
                .unwrap_or(Value::Null),
        )
    }
    pub fn character_icon_filenames(&self, character: u32) -> Vec<String> {
        let Some(sources) = &self.candidate else {
            return Vec::new();
        };
        let Some(master) = sources.characters.get(&character) else {
            return Vec::new();
        };
        let skills = master.loadout.skill_ids().into_iter().filter_map(|id| {
            sources
                .skills
                .get(&id)
                .map(|skill| format!("skill_icon_{:04}.png", skill.icon_id))
        });
        let tactics = master.loadout.tactics_ids().into_iter().filter_map(|id| {
            sources
                .tactics
                .get(&id)
                .map(|tactic| format!("tactics_icon{:05}_0.png", tactic.icon_id))
        });
        skills.chain(tactics).collect()
    }

    pub fn prepare_owned_sale(
        &self,
        state: &Value,
        placement: &str,
        selections: &Value,
        ranks: &Value,
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        let placement = crate::quest::party_storage::SavedPlacementCollection::parse(placement)?;
        crate::quest::storage::prepare_owned_sale(state, &placement, selections, ranks, sources)
    }

    pub fn owned_list(&self, state: &Value, options: &Value) -> Result<Value, String> {
        let mut rows = self.sort_owned(state, options, false)?;
        if options["include_card_marks"] == true {
            add_card_marks(
                state,
                rows.as_array_mut().unwrap(),
                options["quest_placement"].as_str(),
            )?;
        }
        if options["include_sale_locks"] == true {
            let inventory = crate::quest::storage::economy_inventory(state)?;
            let locks = crate::quest::storage::owned_sale_locks(state, inventory)?;
            for owned in rows.as_array_mut().unwrap() {
                let id = owned["owned_instance_id"].to_string();
                owned["sale_locked"] = json!(locks.contains_key(&id));
                owned["inventory_revision"] = state["inventory_revision"].clone();
            }
        }
        let Some(mode) = options["display"].as_str().filter(|mode| *mode != "name") else {
            return Ok(rows);
        };
        if mode == "ability" {
            let settings = state
                .get("owned_unit_settings")
                .map(|_| crate::quest::party_storage::owned_unit_settings(state))
                .transpose()?;
            for owned in rows.as_array_mut().unwrap() {
                let unit = settings
                    .as_ref()
                    .and_then(|units| units.get(&owned["owned_instance_id"].as_u64()?));
                owned["display_value"] = json!(unit.map(|setting| {
                    setting
                        .quest_arena_ability_ids
                        .iter()
                        .map(|&id| {
                            if id == 0 {
                                return "未装備".to_owned();
                            }
                            self.candidate
                                .as_ref()
                                .and_then(|sources| sources.abilities.get(&id))
                                .filter(|ability| !ability.name.trim().is_empty())
                                .map_or_else(
                                    || format!("Ability #{id}"),
                                    |ability| ability.name.clone(),
                                )
                        })
                        .collect::<Vec<_>>()
                        .join(" / ")
                }));
            }
            return Ok(rows);
        }
        for owned in rows.as_array_mut().unwrap() {
            let id = owned["character_id"].as_u64().unwrap() as u32;
            let master = self
                .candidate
                .as_ref()
                .and_then(|sources| sources.characters.get(&id));
            let value = match mode {
                "ep" => Some(crate::quest::storage::displayed_episode_level(
                    state["episode_pt_by_character_id"][id.to_string()]
                        .as_u64()
                        .unwrap_or(0),
                )),
                "limit_break" | "level" => owned[mode].as_u64(),
                "hp" => master.map(|entry| u64::from(entry.hp)),
                "attack" => master.map(|entry| u64::from(entry.attack)),
                "defense" => master.map(|entry| u64::from(entry.defense)),
                "speed" => master.map(|entry| u64::from(entry.speed)),
                "bp" => master.map(|entry| u64::from(entry.bp)),
                _ => return Err("不正な一覧表示項目です。".into()),
            };
            owned["display_value"] = json!(value);
        }
        Ok(rows)
    }

    pub(super) fn sort_owned(
        &self,
        state: &Value,
        options: &Value,
        require_master: bool,
    ) -> Result<Value, String> {
        let inventory = crate::quest::storage::economy_inventory(state)?;
        let attribute = options["attribute"].as_u64();
        let key = options["sort"].as_str();
        if !matches!(
            key,
            None | Some(
                "acquisition"
                    | "level"
                    | "limit_break"
                    | "ep"
                    | "ability"
                    | "rarity"
                    | "bp"
                    | "hp"
                    | "attack"
                    | "defense"
                    | "speed"
                    | "name"
            )
        ) {
            return Err("この並び順に必要な情報を確認できません。".into());
        }
        let masters = self.candidate.as_ref().map(|source| &source.characters);
        let settings = (key == Some("ability") && state.get("owned_unit_settings").is_some())
            .then(|| crate::quest::party_storage::owned_unit_settings(state))
            .transpose()?;
        let mut rows = Vec::new();
        for owned in inventory.as_array().unwrap() {
            if owned["owned_instance_id"] == 0 {
                continue;
            }
            let id = owned["character_id"].as_u64().unwrap() as u32;
            let master = masters.and_then(|table| table.get(&id));
            if require_master && master.is_none()
                || attribute.is_some_and(|value| {
                    master.is_none_or(|entry| u64::from(entry.attribute) != value)
                })
            {
                continue;
            }
            let sort = match key {
                None => Some(0),
                Some("acquisition") => owned["owned_instance_id"].as_u64(),
                Some("level") => owned["level"].as_u64(),
                Some("limit_break") => owned["limit_break"].as_u64(),
                Some("ep") => Some(crate::quest::storage::displayed_episode_level(
                    state["episode_pt_by_character_id"][id.to_string()]
                        .as_u64()
                        .unwrap_or(0),
                )),
                Some("rarity") => options["ranks"][id.to_string()]
                    .as_u64()
                    .filter(|rank| *rank < 5),
                Some("name") => options["ranks"][id.to_string()].as_u64(),
                Some("bp") => master.map(|entry| u64::from(entry.bp)),
                Some("hp") => master.map(|entry| u64::from(entry.hp)),
                Some("attack") => master.map(|entry| u64::from(entry.attack)),
                Some("defense") => master.map(|entry| u64::from(entry.defense)),
                Some("speed") => master.map(|entry| u64::from(entry.speed)),
                _ => None,
            }
            .map(|value| (value, 0_u64));
            let instance = owned["owned_instance_id"].as_u64().unwrap();
            let sort = if key == Some("ability") {
                settings
                    .as_ref()
                    .and_then(|units| units.get(&instance))
                    .map(|setting| {
                        let slots = setting.quest_arena_ability_ids;
                        let equipped = slots.iter().filter(|&&id| id != 0).count() as u64;
                        (equipped, u64::from(slots[0]))
                    })
            } else {
                sort
            };
            rows.push((sort, instance, owned));
        }
        if key.is_some() {
            let descending = options["descending"] == true;
            rows.sort_by(|(left, left_id, _), (right, right_id, _)| {
                let order = match (left, right) {
                    (Some(left), Some(right)) if descending => right.cmp(left),
                    (Some(left), Some(right)) => left.cmp(right),
                    _ => left.is_none().cmp(&right.is_none()),
                };
                order.then_with(|| left_id.cmp(right_id))
            });
        }
        Ok(json!(
            rows.into_iter()
                .map(|(_, _, owned)| owned)
                .collect::<Vec<_>>()
        ))
    }

    pub fn initial_economy_state(&self) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        crate::quest::storage::initial_state(sources).map_err(str::to_owned)
    }

    pub fn initial_ownership_rank_ids(
        &self,
        mode: crate::quest::progress::OwnershipMode,
    ) -> Result<std::collections::BTreeSet<u32>, String> {
        use crate::quest::progress::OwnershipMode;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        Ok(sources
            .characters
            .iter()
            .filter(|(_, character)| mode == OwnershipMode::UrSsrComplete || character.bp == 0)
            .map(|(&id, _)| character_source::base_character_id(id))
            .collect())
    }

    pub fn prepare_initial_ownership(
        &self,
        mode: crate::quest::progress::OwnershipMode,
        collections: &BTreeMap<u32, String>,
    ) -> Result<crate::quest::party_storage::InitialQuestEconomy, String> {
        self.prepare_initial_ownership_after_reset(mode, collections, None)
    }

    pub fn prepare_initial_ownership_after_reset(
        &self,
        mode: crate::quest::progress::OwnershipMode,
        collections: &BTreeMap<u32, String>,
        reset: Option<&Value>,
    ) -> Result<crate::quest::party_storage::InitialQuestEconomy, String> {
        let ranks = self.ownership_ranks(mode, collections)?;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        crate::quest::party_storage::prepare_initial_quest_economy_after_reset(
            sources, mode, &ranks, reset,
        )
    }

    pub fn prepare_ownership_reset(
        &self,
        economy: &Value,
        placement: &str,
        collections: &BTreeMap<u32, String>,
    ) -> Result<crate::quest::party_storage::InitialQuestEconomy, String> {
        use crate::quest::progress::OwnershipMode;
        let ranks = self.ownership_ranks(OwnershipMode::Standard, collections)?;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        crate::quest::party_storage::prepare_ownership_reset(economy, placement, sources, &ranks)
    }

    pub fn prepare_placement_reset(
        &self,
        economy: &Value,
        placement: &str,
        collections: &BTreeMap<u32, String>,
    ) -> Result<crate::quest::party_storage::InitialQuestEconomy, String> {
        let ranks =
            self.ownership_ranks(crate::quest::progress::OwnershipMode::Standard, collections)?;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        crate::quest::party_storage::prepare_placement_reset(economy, placement, sources, &ranks)
    }

    fn ownership_ranks(
        &self,
        mode: crate::quest::progress::OwnershipMode,
        collections: &BTreeMap<u32, String>,
    ) -> Result<BTreeMap<u32, u8>, String> {
        Self::read_collection_ranks(self.initial_ownership_rank_ids(mode)?, collections)
    }

    fn read_collection_ranks(
        ids: impl IntoIterator<Item = u32>,
        collections: &BTreeMap<u32, String>,
    ) -> Result<BTreeMap<u32, u8>, String> {
        ids.into_iter()
            .map(|id| {
                collections
                    .get(&id)
                    .and_then(|text| character_source::collection_rarity(text))
                    .map(|rank| (id, rank))
                    .ok_or_else(|| {
                        format!("Missing or invalid official rank for base Character {id}")
                    })
            })
            .collect()
    }

    pub fn random_quest_helpers(
        &self,
        collections: &BTreeMap<u32, String>,
        names: &Value,
        seed: u64,
        quest_id: Option<u32>,
    ) -> Result<Value, String> {
        use crate::quest::character_growth::{MAX_AWAKENINGS, maximum_level};
        use game_logic::{model::Rarity, pseudorandom::Random};

        const QUEST_HELPER_CANDIDATE_COUNT: usize = 10;
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Validated masters are unavailable")?;
        let eligible = sources
            .characters
            .keys()
            .copied()
            .filter(|id| {
                quest_id.is_none_or(|quest_id| {
                    crate::quest::party::validate_quest_character_attributes(
                        quest_id,
                        std::iter::once(*id),
                        sources,
                    )
                    .is_ok()
                })
            })
            .collect::<Vec<_>>();
        let rank_ids = eligible
            .iter()
            .map(|&id| character_source::base_character_id(id))
            .collect::<std::collections::BTreeSet<_>>();
        let ranks = Self::read_collection_ranks(rank_ids, collections)?;
        let candidates = eligible
            .into_iter()
            .filter(|id| {
                ranks
                    .get(&character_source::base_character_id(*id))
                    .and_then(|&rank| Rarity::try_from(u32::from(rank)).ok())
                    .is_some_and(|rank| matches!(rank, Rarity::Ssr | Rarity::Ur))
            })
            .collect::<Vec<_>>();
        let count =
            u32::try_from(candidates.len()).map_err(|_| "Too many Quest helper candidates")?;
        if count == 0 {
            return Err("助っ人候補のSSR・URキャラクターを確認できません。".into());
        }
        let mut random = Random::new(seed);
        let helpers = (0..QUEST_HELPER_CANDIDATE_COUNT)
            .map(|index| {
                let character_id = candidates[random.next_bounded(count) as usize];
                let master = &sources.characters[&character_id];
                let name = character_source::collection_name(character_id, names)
                    .ok_or("助っ人候補のキャラクター名を確認できません。")?;
                let level = maximum_level(u64::from(character_id))
                    .ok_or("助っ人候補の上限Lvを確認できません。")?;
                let ability_ids = [0_u32; crate::quest::party::SLOT_COUNT];
                let follower_character_ids = [0_u32; game_logic::follower::FOLLOWER_SLOT_COUNT];
                Ok(
                    json!({"player_name":name,"character_name":name,"character_id":character_id,"skill_allowed":false,
                    "source_id":format!("{seed}:{index}"),"level":level,"awakening_count":MAX_AWAKENINGS,
                    "attribute":master.attribute,"hp":master.hp,"attack":master.attack,"defense":master.defense,
                    "speed":format!("{:?}", game_logic::model::SpeedRank::try_from(u32::from(master.speed))
                        .map_err(|_| "助っ人候補の速度ランクを確認できません。")?)
                        .to_uppercase().replace("PLUS", "+").replace("MINUS", "-"),
                    "ability_ids":ability_ids,"follower_character_ids":follower_character_ids}),
                )
            })
            .collect::<Result<Vec<_>, &str>>()?;
        Ok(json!(helpers))
    }
    pub fn item_balances(&self, state: &Value) -> Result<Value, String> {
        use crate::quest::data::MAX_OFFLINE_AMOUNT;
        use std::collections::BTreeSet;

        crate::quest::storage::economy_inventory(state)?;
        let master = self.candidate.as_ref().map(|sources| &sources.items);
        let balances = state["balances"]
            .as_object()
            .ok_or("不正なItem残高です。")?;
        let ids = balances
            .keys()
            .chain(master.into_iter().flat_map(|items| items.keys()))
            .map(|key| crate::serialization::json::canonical_u32(key))
            .chain((1..=4).map(Ok))
            .collect::<Result<BTreeSet<_>, _>>()?;
        let mut display = Vec::new();
        for id in ids {
            if id == 0 {
                return Err("不正なItem IDです。".into());
            }
            let key = id.to_string();
            let amount = balances
                .get(&key)
                .map_or(Some(0), |amount| amount.as_u64())
                .filter(|amount| *amount <= MAX_OFFLINE_AMOUNT)
                .ok_or("不正なItem残高です。")?;
            display.push(json!({"item_id":id,"name":self.offline_item_label(id),"amount":amount}));
        }
        Ok(json!(display))
    }
    pub fn home_progress(&self, state: &Value, collections: &Value) -> Result<Value, String> {
        let ids = self
            .candidate
            .iter()
            .flat_map(|sources| sources.characters.keys().copied());
        let mut progress = crate::quest::storage::home_progress(state, ids, |id| {
            character_source::collection_name(id, collections)
        })?;
        progress["balances"] = self.item_balances(state)?;
        let mut labels = BTreeMap::new();
        for result in progress["history"].as_array().into_iter().flatten() {
            if result["outcome"] == "defeat" {
                continue;
            }
            let items = [
                &result["fixed_rewards"],
                &result["drops"],
                &result["recovery_reductions"]["items"],
            ];
            for entry in items
                .into_iter()
                .filter_map(Value::as_array)
                .flatten()
                .chain(std::iter::once(&result["gold_reward"]))
            {
                if let Some(id) = entry["item_id"]
                    .as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                {
                    labels
                        .entry(id)
                        .or_insert_with(|| self.offline_item_label(id));
                }
            }
        }
        progress["itemLabels"] = json!(labels);
        Ok(progress)
    }
    pub fn offline_item_label(&self, id: u32) -> String {
        if let Some(item) = self
            .candidate
            .as_ref()
            .and_then(|sources| sources.items.get(&id.to_string()))
        {
            if item.name.trim().is_empty() {
                return format!("Item #{id}");
            }
            return item.name.clone();
        }
        offline_item_source::known_name(id)
            .map_or_else(|| format!("Item #{id}（Master未収録）"), str::to_owned)
    }
    pub fn offline_item_icon_filename(&self, id: u32) -> Option<String> {
        self.candidate
            .as_ref()?
            .items
            .get(&id.to_string())
            .map(|item| &item.icon_file_name)
            .filter(|name| !name.is_empty())
            .cloned()
    }
}
impl Catalog {
    pub fn owned_detail(
        &self,
        state: &Value,
        instance: &Value,
        character: u32,
        collections: &Value,
    ) -> Result<Value, String> {
        let instance = crate::serialization::value::positive_safe_u64(instance)
            .ok_or("Invalid owned instance ID")?;
        let inventory = crate::quest::storage::economy_inventory(state)?;
        let locks = crate::quest::storage::owned_sale_locks(state, inventory)?;
        let record = inventory
            .as_array()
            .unwrap()
            .iter()
            .find(|slot| {
                slot["owned_instance_id"].as_u64() == Some(instance)
                    && slot["character_id"].as_u64() == Some(u64::from(character))
            })
            .ok_or("選択した所持個体を確認できません。")?;
        let master = self
            .candidate
            .as_ref()
            .and_then(|source| source.characters.get(&character));
        let points = state["episode_pt_by_character_id"][character.to_string()]
            .as_u64()
            .unwrap_or(0);
        let (helper, leader) = if crate::quest::progress::has_progress_fields(state) {
            let progress = crate::quest::progress::ProgressStatus::from_economy(state)?;
            (progress.quest_helper, progress.leader)
        } else {
            (None, None)
        };
        Ok(json!({"owned":record,"master":master,"episode_pt":points,
            "icon_filenames":self.character_icon_filenames(character),
            "sale_locked":locks.contains_key(&instance.to_string()),
            "quest_helper":helper,
            "leader":leader,
            "inventory_revision":state["inventory_revision"],
            "episode_level":crate::quest::storage::displayed_episode_level(points),
            "name":crate::assets::character_source::collection_name(character, collections)}))
    }
}
