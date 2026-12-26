use super::super::Catalog;
use serde_json::{Value, json};

const CANDIDATE_COLUMNS: usize = 3;

fn ability_display_category(effect: &str) -> &'static str {
    match effect {
        "SELF_BUFF_ATK"
        | "SELF_BUFF_DEF"
        | "SELF_BUFF_ATK_DEF"
        | "FRIEND_ONE_BUFF_ATK"
        | "FRIEND_ONE_BUFF_DEF"
        | "ALL_FRIEND_BUFF_ATK"
        | "ALL_FRIEND_BUFF_DEF"
        | "ENEMY_ONE_DEBUFF_ATK"
        | "ENEMY_ONE_DEBUFF_DEF"
        | "ALL_ENEMY_DEBUFF_ATK"
        | "ALL_ENEMY_DEBUFF_DEF" => "stats",
        "SELF_BUFF_NORMAL_ATTACK_DAMAGE"
        | "IGNORE_ENEMY_DEF"
        | "ENEMY_ONE_DAMAGE_X2"
        | "SELF_DAMAGE_X2"
        | "SELF_BUFF_FLAT_SKILL_DAMAGE"
        | "FOLLOW_UP_ATTACK" => "attack",
        "SELF_EVADE"
        | "SELF_COUNTER"
        | "SELF_EVADE_COUNTER"
        | "COVER_FRIEND"
        | "SELF_TAKE_ALL_DAMAGE"
        | "SELF_SURVIVE_HP1" => "defense",
        "ENEMY_INFLICT_COMA"
        | "ENEMY_INFLICT_POISON"
        | "ENEMY_INFLICT_NO_AREA_ATTACK"
        | "ENEMY_INFLICT_BLIND" => "ailments",
        _ => "other",
    }
}

fn sortie_party(
    party: &crate::quest::party_storage::SavedPlacementParty,
    economy: &Value,
    sources: &crate::assets::game_assets::Sources,
    available: bool,
    eligible: bool,
) -> Value {
    let members: Vec<_> = party.members.iter().map(|member| {
        // Only a projected party has verified ownership, equipment and Master references.
        let equipment = if available {
            &economy["owned_unit_settings"][member.owned_instance_id.to_string()]["quest_arena_ability_ids"]
        } else {
            &Value::Null
        };
        let names: Vec<_> = equipment.as_array().into_iter().flatten()
            .filter_map(|id| u32::try_from(id.as_u64()?).ok())
            .filter_map(|id| sources.abilities.get(&id).map(|ability| &ability.name))
            .collect();
        json!({"character_id":member.character_id,"position_no":member.position_no,
            "ability_ids":equipment,"ability_names":names})
    }).collect();
    let formation = sources
        .formations
        .get(&party.formation_id)
        .map(|formation| &formation.name);
    json!({"party_id":party.party_id,"party_name":party.party_name,
        "formation_id":party.formation_id,"formation_name":formation,"members":members,"eligible":eligible})
}

impl Catalog {
    pub(crate) const PARTY_MASTERS_UNAVAILABLE: &str = "編成を検証するMasterが未取得です。";

    pub fn quest_routes(&self) -> Result<Value, String> {
        self.candidate
            .as_ref()
            .and_then(|source| source.quest_routes.as_ref())
            .map(|routes| json!(routes))
            .ok_or_else(|| "Quest遷移辞書を確認できません。".into())
    }

    pub fn saved_quest_parties(
        &self,
        text: &str,
        state: &Value,
        party_id: Option<f64>,
    ) -> Result<Value, String> {
        let saved = crate::quest::party::SavedParties::parse(text)?;
        let candidate = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        if let Some(id) = party_id {
            let id = crate::serialization::value::positive_safe_u64(&json!(id as u64))
                .filter(|parsed| *parsed as f64 == id)
                .ok_or("Invalid Quest party ID")?;
            return Ok(json!(saved.project(id, state, candidate)?));
        }
        Ok(json!({"collection":saved,"available_ids":saved.available_ids(state, candidate)?}))
    }

    pub fn project_saved_quest_placement(
        &self,
        text: &str,
        economy: &Value,
        party_id: Option<u32>,
        ranks: &std::collections::BTreeMap<u32, u8>,
        expected: Option<&crate::quest::party_storage::PlacementRevisions>,
    ) -> Result<Value, String> {
        self.project_sortie_placement(text, economy, party_id, ranks, expected, None)
    }

    pub fn project_sortie_placement(
        &self,
        text: &str,
        economy: &Value,
        party_id: Option<u32>,
        ranks: &std::collections::BTreeMap<u32, u8>,
        expected: Option<&crate::quest::party_storage::PlacementRevisions>,
        quest_id: Option<u32>,
    ) -> Result<Value, String> {
        use crate::quest::party::validate_quest_character_attributes;
        let saved = crate::quest::party_storage::SavedPlacementCollection::parse(text)?;
        if let Some(expected) = expected {
            saved.verify_revisions(economy, expected)?;
        }
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        if let Some(id) = party_id {
            let party = saved.project(id, economy, sources, ranks)?;
            if let Some(quest) = quest_id {
                validate_quest_character_attributes(
                    quest,
                    party.members.iter().map(|member| member.character_id),
                    sources,
                )?;
            }
            return serde_json::to_value(party).map_err(|error| error.to_string());
        }
        let available = saved.available_ids(economy, sources, ranks)?;
        let mut result = json!({"collection":saved,"available_ids":available,
            "owned_unit_settings_revision":crate::quest::party_storage::owned_unit_settings_revision(economy)?});
        if quest_id.is_none() {
            result["summary_followers"] = json!(
                crate::quest::party_storage::SavedPlacementCollection::summary_followers(
                    economy, sources, ranks
                )?
            );
        }
        if let Some(quest) = quest_id {
            let eligible: Vec<_> = saved
                .parties
                .iter()
                .filter(|party| available.contains(&party.party_id))
                .filter(|party| {
                    validate_quest_character_attributes(
                        quest,
                        party.members.iter().map(|member| member.character_id),
                        sources,
                    )
                    .is_ok()
                })
                .map(|party| party.party_id)
                .collect();
            result["eligible_ids"] = json!(eligible);
            result["sortie_parties"] = json!(
                saved
                    .parties
                    .iter()
                    .map(|party| sortie_party(
                        party,
                        economy,
                        sources,
                        available.contains(&party.party_id),
                        eligible.contains(&party.party_id)
                    ))
                    .collect::<Vec<_>>()
            );
        }
        Ok(result)
    }

    pub fn validate_quest_party_changes(
        &self,
        previous: Option<&str>,
        text: &str,
        economy: &Value,
    ) -> Result<Value, String> {
        use crate::quest::party::SavedParties;
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let previous = previous.map(SavedParties::parse).transpose()?;
        let saved = SavedParties::parse(text)?;
        let old_revision = previous.as_ref().map_or(0, |old| old.revision);
        if old_revision.checked_add(1) != Some(saved.revision) {
            return Err(crate::quest::party_storage::REVISION_CONFLICT.into());
        }
        saved.validate_changes(previous.as_ref(), economy, sources)?;
        Ok(json!(saved))
    }

    pub fn validate_quest_placement_changes(
        &self,
        previous: &str,
        proposed: &str,
        economy: &Value,
        expected: &crate::quest::party_storage::PlacementRevisions,
    ) -> Result<Value, String> {
        use crate::quest::party_storage::SavedPlacementCollection;
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let previous = SavedPlacementCollection::parse(previous)?;
        let proposed = SavedPlacementCollection::parse(proposed)?;
        proposed.validate_changes(&previous, economy, sources, expected)?;
        serde_json::to_value(proposed).map_err(|error| error.to_string())
    }

    pub fn prepare_quest_placement_and_equipment(
        &self,
        previous: &str,
        proposed: &str,
        economy: &Value,
        expected: &crate::quest::party_storage::PlacementRevisions,
        edits: &[crate::quest::party_equipment::EquipmentEdit],
    ) -> Result<Value, String> {
        use crate::quest::party_storage::SavedPlacementCollection;
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let previous = SavedPlacementCollection::parse(previous)?;
        let proposed = SavedPlacementCollection::parse(proposed)?;
        crate::quest::party_equipment::prepare_placement_and_equipment(
            &previous, &proposed, economy, sources, expected, edits,
        )
    }

    pub fn party(&self, text: &str) -> Result<Value, String> {
        let party = crate::quest::party::QuestPartyData::parse_saved(text)?;
        let candidate = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        party.validate(candidate)?;
        serde_json::to_value(party).map_err(|e| e.to_string())
    }

    pub fn party_character_abilities(&self) -> Result<Value, String> {
        self.party_choices(&Value::Null)
    }

    pub fn quest_party_summary(
        &self,
        members: &[crate::quest::party::Member],
    ) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let mut bp = 0_u64;
        let mut hp = 0_f32;
        let mut attack = 0_f32;
        let mut defense = 0_f32;
        let mut statuses = Vec::with_capacity(members.len());
        for member in members {
            let master = sources
                .characters
                .get(&member.character_id)
                .ok_or("unknown Quest Character")?;
            let status = member.battle_stats(sources)?;
            // Each total is the sum of the same follower-adjusted values used for PartyRank.
            bp += u64::from(master.bp);
            hp += status.max_hp;
            attack += status.attack;
            defense += status.defense;
            statuses.push(status);
        }
        let rank = if let Some((first, rest)) = statuses.split_first_mut() {
            const QUEST_THRESHOLD_FRACTION: f32 = 0.8;
            // An integer total crosses a Quest bound iff floor(total / 0.8)
            // crosses the corresponding common bound. Keep the member speeds
            // so the shared calculator still averages them over the full party.
            first.max_hp = hp.floor() / QUEST_THRESHOLD_FRACTION;
            first.attack = attack.floor() / QUEST_THRESHOLD_FRACTION;
            first.defense = defense.floor() / QUEST_THRESHOLD_FRACTION;
            for status in rest {
                status.max_hp = 0.0;
                status.attack = 0.0;
                status.defense = 0.0;
            }
            Some(
                format!(
                    "{:?}",
                    game_logic::party_rank::calculate(&statuses)
                        .map_err(|error| error.to_string())?
                )
                .to_uppercase()
                .replace("PLUS", "+")
                .replace("MINUS", "-"),
            )
        } else {
            None
        };
        Ok(json!({"rank":rank,"bp":bp,"hp":hp,"attack":attack,"defense":defense}))
    }

    pub fn party_choices(&self, collections: &Value) -> Result<Value, String> {
        let sources = self
            .candidate
            .as_ref()
            .filter(|_| self.party_ready)
            .ok_or(Self::PARTY_MASTERS_UNAVAILABLE)?;
        let characters = self.character_choices(collections);
        let abilities = sources
            .abilities
            .iter()
            .map(|(id, ability)| {
                Ok(json!({
                    "ability_id":id,"name":ability.name,"description":ability.description,
                    "allowed_attributes":ability.allowed_attributes,
                    "effect_group":crate::quest::party::effect_group(ability)?,
                    "display_category":ability_display_category(&ability.effect),
                }))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let formations = sources
            .formations
            .iter()
            .map(|(id, formation)| {
                json!({"formation_id":id,"name":formation.name,
                    "positions":formation.positions.keys().copied().collect::<Vec<_>>(),
                    "position_effects":formation.positions})
            })
            .collect::<Vec<_>>();
        Ok(json!({"characters":characters,"abilities":abilities,"formations":formations}))
    }
    pub fn saved_party_choices(
        &self,
        state: &Value,
        collections: &Value,
        order: &Value,
    ) -> Result<Value, String> {
        let mut choices = self.party_choices(collections)?;
        let characters: std::collections::BTreeMap<_, _> = choices["characters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|character| (character["character_id"].as_u64().unwrap(), character))
            .collect();
        let inventory = self.sort_owned(state, order, true)?;
        let owned: Vec<_> = inventory
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|owned| {
                let instance = owned["owned_instance_id"].as_u64().filter(|id| *id != 0)?;
                let mut character = (*characters.get(&owned["character_id"].as_u64()?)?).clone();
                character["owned_instance_id"] = json!(instance);
                character["limit_break"] = owned["limit_break"].clone();
                Some(character)
            })
            .collect();
        let slots: Vec<_> = owned
            .iter()
            .enumerate()
            .map(|(index, character)| {
                // Slot = sorted candidate index + 1. Row = slot / 3, column = slot % 3.
                let slot = index + 1;
                json!({
                    "owned_instance_id": character["owned_instance_id"],
                    "row": slot / CANDIDATE_COLUMNS,
                    "column": slot % CANDIDATE_COLUMNS,
                })
            })
            .collect();
        choices["candidate_grid"] = json!({
            "columns": CANDIDATE_COLUMNS,
            "scene": "user/unit/formation/quest",
            "frame": "ui.window.unit_single",
            "remove": {"reference": "ui.button.select_remove_unit_single", "row": 0, "column": 0},
            "candidates": slots,
        });
        choices["characters"] = json!(owned);
        Ok(choices)
    }
    pub fn character_choices(&self, collections: &Value) -> Vec<Value> {
        self.candidate
            .iter()
            .flat_map(|sources| sources.characters.values())
            .map(|character| {
                let label = crate::assets::character_source::party_label(character, collections);
                let name = crate::assets::character_source::collection_name(character.id, collections);
                json!({"character_id":character.id,"attribute":character.attribute,"label":label,"name":name})
            })
            .collect()
    }
}
