use wasm_bindgen::prelude::*;

mod audio_dictionary;
mod catalog_validation;
mod display_models;
mod import_index;
mod offline_economy;
mod party_equipment;
mod quest_wave;
mod static_sources;

#[wasm_bindgen]
pub fn image_source(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid image source arguments")
            .and_then(|a| crate::assets::image_source::dispatch(method, &a)),
    )
}

#[wasm_bindgen]
pub fn image_mime(extension: &str, bytes: &[u8]) -> Result<String, JsValue> {
    crate::assets::image_source::mime(extension, bytes)
        .map(str::to_owned)
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn local_asset_path(path: &str) -> bool {
    crate::assets::browser_policy::local_path(path)
}
#[wasm_bindgen]
pub fn scene_asset_reference(path: &str) -> Result<Vec<String>, JsValue> {
    use scene_logic::asset::{AssetPath, PathUse};
    let path = AssetPath::new(path, PathUse::Runtime)
        .map_err(|_| JsValue::from_str("Unsafe Scene asset path"))?;
    Ok(vec![
        path.relative().to_owned(),
        path.key().into_owned(),
        path.extension().unwrap_or_default().to_ascii_lowercase(),
    ])
}
#[wasm_bindgen]
pub fn asset_policy(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid asset policy input")
        .and_then(|a| crate::assets::browser_policy::dispatch(method, &a));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn story_entry_parameters(part: &str, quest_id: &str, verified_quest_ids: &str) -> String {
    use crate::assets::browser_policy::{STORY_ENTRY_FILENAME, STORY_INDEX, StoryLaunch};

    let result = (|| {
        let part = crate::serialization::json::parse(part)?;
        let quest_id = crate::serialization::json::parse(quest_id)?;
        let verified_quest_ids: Vec<u32> = crate::serialization::json::parse(verified_quest_ids)?;
        let launch = StoryLaunch::for_quest(part, quest_id, |_, _, _| {
            verified_quest_ids.contains(&quest_id)
        })
        .ok_or("unverified_story_episode")?;
        let (_, extension) = STORY_ENTRY_FILENAME
            .rsplit_once('.')
            .ok_or("invalid_story_entry_filename")?;
        Ok(serde_json::json!({
            "basename":STORY_ENTRY_FILENAME,
            "extension":extension,
            "sid":launch.sid(),
            "story_index":STORY_INDEX,
        }))
    })();
    crate::platform::response(result)
}

#[wasm_bindgen]
pub struct StoryDictionary(crate::assets::browser_policy::StoryAssetIndex);

#[wasm_bindgen]
pub struct StoryAssetReference(crate::assets::browser_policy::VerifiedStoryAsset);

type StoryAssetDigests = std::collections::BTreeMap<String, [u8; 32]>;

#[wasm_bindgen]
impl StoryDictionary {
    pub fn for_entry(
        dictionary: &[u8],
        active_record: &str,
        release_manifest: &[u8],
    ) -> Result<StoryDictionary, JsValue> {
        crate::assets::browser_policy::StoryAssetIndex::from_active_dictionary(
            dictionary,
            "html",
            active_record,
            release_manifest,
            |path| {
                path.strip_prefix("./assets/")
                    .is_some_and(crate::assets::browser_policy::safe_asset)
            },
        )
        .map(Self)
        .map_err(JsValue::from_str)
    }

    pub fn entry_candidate_paths(&self, generation: u64) -> Result<Vec<String>, JsValue> {
        self.candidate_paths(
            crate::assets::browser_policy::STORY_ENTRY_FILENAME,
            generation,
        )
    }

    pub fn verify_entry(&self, verified_digests: &str) -> Result<(), JsValue> {
        let digests: StoryAssetDigests = crate::serialization::json::parse(verified_digests)
            .map_err(|_| JsValue::from_str("invalid_story_asset_digests"))?;
        self.0
            .resolve_verified_path(
                crate::assets::browser_policy::STORY_ENTRY_FILENAME,
                |path| Ok(digests.get(path).copied()),
            )
            .map(|_| ())
            .map_err(JsValue::from_str)
    }

    pub fn supports_extension(extension: &str) -> bool {
        crate::assets::browser_policy::supported_story_extension(extension)
    }

    #[wasm_bindgen(constructor)]
    pub fn new(
        dictionary: &[u8],
        extension: &str,
        active_record: &str,
        release_manifest: &[u8],
        approved_paths: Vec<String>,
    ) -> Result<StoryDictionary, JsValue> {
        let approved: std::collections::BTreeSet<_> = approved_paths.into_iter().collect();
        crate::assets::browser_policy::StoryAssetIndex::from_active_dictionary(
            dictionary,
            extension,
            active_record,
            release_manifest,
            |path| approved.contains(path),
        )
        .map(Self)
        .map_err(JsValue::from_str)
    }

    pub fn candidate_paths(
        &self,
        basename: &str,
        dictionary_generation: u64,
    ) -> Result<Vec<String>, JsValue> {
        self.0
            .candidate_paths(basename, dictionary_generation)
            .map_err(JsValue::from_str)
    }

    pub fn resolve_verified_asset(
        &self,
        basename: &str,
        dictionary_generation: u64,
        local_change_revision: u64,
        verified_digests: &str,
    ) -> Result<StoryAssetReference, JsValue> {
        use crate::assets::browser_policy::StoryAssetRevision;
        let digests: StoryAssetDigests = crate::serialization::json::parse(verified_digests)
            .map_err(|_| JsValue::from_str("invalid_story_asset_digests"))?;
        self.0
            .resolve_verified_asset(
                basename,
                StoryAssetRevision {
                    dictionary_generation,
                    local_change_revision,
                },
                |path| Ok(digests.get(path).copied()),
            )
            .map(StoryAssetReference)
            .map_err(JsValue::from_str)
    }
}

#[wasm_bindgen]
impl StoryAssetReference {
    pub fn path_if_current(
        &self,
        dictionary_generation: u64,
        local_change_revision: u64,
        verified_digests: &str,
    ) -> Result<String, JsValue> {
        use crate::assets::browser_policy::StoryAssetRevision;
        let digests: StoryAssetDigests = crate::serialization::json::parse(verified_digests)
            .map_err(|_| JsValue::from_str("invalid_story_asset_digests"))?;
        self.0
            .path_if_current(
                StoryAssetRevision {
                    dictionary_generation,
                    local_change_revision,
                },
                |path| Ok(digests.get(path).copied()),
            )
            .map(str::to_owned)
            .map_err(JsValue::from_str)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct GameAssetsCore(crate::assets::catalog::Catalog);

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn revision_feature_status(&self, allow_unavailable_quests: Option<bool>) -> String {
        self.0
            .revision_feature_status(allow_unavailable_quests.unwrap_or(false))
            .to_string()
    }
    pub fn fixed_feature_diagnostic(&self, path: &str) -> String {
        crate::platform::response(
            self.0
                .fixed_feature_diagnostic(path)
                .map(|value| serde_json::json!(value)),
        )
    }
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn status(&self) -> String {
        self.0.status().to_string()
    }
    pub fn set_status(&mut self, value: &str) -> Result<(), JsValue> {
        self.0.set_status(
            serde_json::from_str(value)
                .map_err(|_| JsValue::from_str("Invalid GameAssets status"))?,
        );
        Ok(())
    }
    pub fn ids(&self, quest: bool) -> String {
        self.0.ids(quest).to_string()
    }
    pub fn require_quest_route(&self, quest_id: u32) -> String {
        crate::platform::response(
            self.0
                .require_quest_route(quest_id)
                .map(|()| serde_json::Value::Null)
                .map_err(str::to_owned),
        )
    }

    pub fn quest_ready(&self, id: &str) -> String {
        self.0
            .quest_ready(&serde_json::from_str(id).unwrap_or(serde_json::Value::Null))
            .to_string()
    }
    pub fn quest_entries(&self) -> String {
        self.0.quest_entries().to_string()
    }
    pub fn quest_attack_effect(
        &self,
        quest_id: u32,
        actor_id: u32,
        ally: bool,
        display: &str,
        available: &str,
    ) -> String {
        let result = (|| {
            let display = crate::serialization::json::parse(display)?;
            let available: Option<serde_json::Value> =
                crate::serialization::json::parse(available)?;
            self.0
                .quest_attack_effect(quest_id, actor_id, ally, display, available.as_ref())
        })();
        crate::platform::response(result)
    }
    pub fn quest_skill_timing(&self, skill_id: u32) -> String {
        crate::platform::response(self.0.quest_skill_timing(skill_id))
    }
    pub fn quest_skill_voice(&self, skill_id: u32) -> String {
        crate::platform::response(
            self.0
                .quest_skill_voice(skill_id)
                .map(|voice| serde_json::json!(voice)),
        )
    }
    pub fn quest_reward_capacity(&self, id: &str, party_text: &str, cleared: bool) -> String {
        let result = serde_json::from_str::<u32>(id)
            .map_err(|_| "不正なQuestIDです。".to_owned())
            .and_then(|id| self.0.quest_reward_capacity(id, party_text, cleared));
        crate::platform::response(result)
    }
    pub fn party_character_abilities(&self, collections: Vec<String>) -> String {
        crate::platform::response(self.0.party_choices(&Self::name_collections(collections)))
    }
    pub fn quest_party_summary(&self, members: &str) -> String {
        crate::platform::response(
            serde_json::from_str::<Vec<crate::quest::party::Member>>(members)
                .map_err(|error| error.to_string())
                .and_then(|members| self.0.quest_party_summary(&members)),
        )
    }
    pub fn character_choices(&self, collections: Vec<String>) -> String {
        serde_json::Value::Array(
            self.0
                .character_choices(&Self::name_collections(collections)),
        )
        .to_string()
    }
    fn name_collections(collections: Vec<String>) -> serde_json::Value {
        use crate::assets::character_source::{COLLECTION_FILES, parse_name_collection};
        let collections = COLLECTION_FILES
            .into_iter()
            .zip(collections)
            .filter_map(|(name, text)| {
                parse_name_collection(name, &text)
                    .ok()
                    .map(|value| (name.trim_end_matches(".json").into(), value))
            })
            .collect::<serde_json::Map<String, serde_json::Value>>();
        collections.into()
    }
    pub fn party(&self, text: &str) -> String {
        match self.0.party(text) {
            Ok(value) => serde_json::json!({"ok":true,"value":value}),
            Err(error) => {
                let code = match error.as_str() {
                    crate::quest::party::UNSUPPORTED_SCHEMA => "QUEST_PARTY_SCHEMA_UNSUPPORTED",
                    crate::assets::catalog::Catalog::PARTY_MASTERS_UNAVAILABLE => {
                        "QUEST_PARTY_MASTER_UNAVAILABLE"
                    }
                    _ => "QUEST_PARTY_INVALID",
                };
                serde_json::json!({"ok":false,"error":error,"code":code})
            }
        }
        .to_string()
    }

    pub fn quest_routes(&self) -> String {
        crate::platform::response(self.0.quest_routes())
    }
    pub fn owned_list(&self, economy: &str, options: &str) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            let options = crate::serialization::json::parse(options)?;
            self.0.owned_list(&state, &options)
        })())
    }
    pub fn prepare_owned_sale(
        &self,
        economy: &str,
        placement: &str,
        selections: &str,
        ranks: &str,
    ) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            let selections = crate::serialization::json::parse(selections)?;
            let ranks = crate::serialization::json::parse(ranks)?;
            self.0
                .prepare_owned_sale(&state, placement, &selections, &ranks)
        })())
    }
    pub fn owned_detail(
        &self,
        economy: &str,
        instance: f64,
        character: u32,
        names: Vec<String>,
    ) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            let id = instance as u64;
            if id as f64 != instance {
                return Err("Invalid owned instance ID".into());
            }
            self.0.owned_detail(
                &state,
                &serde_json::json!(id),
                character,
                &Self::name_collections(names),
            )
        })())
    }

    pub fn saved_party_choices(
        &self,
        economy: &str,
        collections: Vec<String>,
        order: Option<String>,
    ) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            let order = crate::serialization::json::parse(order.as_deref().unwrap_or("null"))?;
            self.0
                .saved_party_choices(&state, &Self::name_collections(collections), &order)
        })())
    }

    pub fn saved_quest_parties(&self, text: &str, economy: &str, party_id: Option<f64>) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            self.0.saved_quest_parties(text, &state, party_id)
        })())
    }

    pub fn validate_quest_party_changes(
        &self,
        previous: Option<String>,
        text: &str,
        economy: &str,
    ) -> String {
        crate::platform::response((|| {
            let state = crate::serialization::json::parse(economy)?;
            self.0
                .validate_quest_party_changes(previous.as_deref(), text, &state)
        })())
    }
}
