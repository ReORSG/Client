use super::game_assets::{self, Sources};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

mod display_settings;
mod economy;
mod gacha;
mod quest;

pub(crate) struct CatalogInputs {
    pub(crate) manifest: game_assets::Manifest,
    pub(crate) files: BTreeMap<String, String>,
    invalid_text: BTreeSet<String>,
}

impl CatalogInputs {
    pub(crate) fn parse(manifest: &str, files: &str) -> Result<Self, String> {
        let manifest = game_assets::manifest(manifest)?;
        let inputs: BTreeMap<String, Option<String>> =
            serde_json::from_str(files).map_err(|error| error.to_string())?;
        Ok(Self::from_files(manifest, inputs))
    }

    pub(crate) fn from_files(
        manifest: game_assets::Manifest,
        inputs: BTreeMap<String, Option<String>>,
    ) -> Self {
        let mut invalid_text = BTreeSet::new();
        let files = inputs
            .into_iter()
            .filter_map(|(path, text)| match text {
                Some(text) => Some((path, text)),
                None => {
                    invalid_text.insert(path);
                    None
                }
            })
            .collect();
        Self {
            manifest,
            files,
            invalid_text,
        }
    }
}

pub struct Catalog {
    candidate: Option<Sources>,
    party_ready: bool,
    status: Value,
}
impl Default for Catalog {
    fn default() -> Self {
        Self {
            candidate: None,
            party_ready: false,
            status: json!({"ok":false,"error":"ゲームデータが未取得です。","kind":"missing"}),
        }
    }
}
impl Catalog {
    pub fn status(&self) -> Value {
        self.status.clone()
    }
    pub fn fixed_feature_diagnostic(&self, path: &str) -> Result<Option<&str>, String> {
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified GameAssets are unavailable")?;
        if path.starts_with("./assets/gacha/") {
            super::gacha_source::identity(path)?;
            return Ok(sources
                .gacha_blockers
                .get(path)
                .into_iter()
                .flatten()
                .find(|reason| reason.starts_with("invalid_gacha"))
                .map(String::as_str));
        }
        let id = game_assets::quest_id(path)?;
        let blockers = sources
            .quest_blockers
            .get(&id)
            .into_iter()
            .flatten()
            .filter(|reason| {
                reason.starts_with("invalid_quest_definition:")
                    || reason.starts_with("unresolved_enemy_skill:")
            });
        Ok(quest::invalid_quest_input(blockers).map(String::as_str))
    }
    pub fn set_status(&mut self, value: Value) {
        self.status = value;
    }
    pub fn ids(&self, quest: bool) -> Value {
        let Some(candidate) = &self.candidate else {
            return json!([]);
        };
        if quest {
            json!(candidate.quest_paths.keys().collect::<Vec<_>>())
        } else {
            json!(candidate.characters.keys().collect::<Vec<_>>())
        }
    }
    pub fn revision_feature_status(&self, allow_unavailable_quests: bool) -> Value {
        let quest = self.revision_quests(allow_unavailable_quests);
        if quest["ok"] != true {
            return quest;
        }
        ["normal", "rare"]
            .into_iter()
            .map(|kind| self.gacha_ready(kind, 0))
            .find(|ready| ready["kind"] == "invalid_published_data")
            .unwrap_or_else(|| json!({"ok":true}))
    }
    pub fn validate(&mut self, manifest: &str, files: &str) -> Result<Value, String> {
        self.validate_inputs(&CatalogInputs::parse(manifest, files)?)
    }

    pub(crate) fn validate_inputs(&mut self, inputs: &CatalogInputs) -> Result<Value, String> {
        let sources = game_assets::sources_with_invalid_text(
            &inputs.manifest,
            &inputs.files,
            &inputs.invalid_text,
        )?;
        self.party_ready = ["character_csv", "ability_csv", "formation_csv"]
            .iter()
            .all(|kind| inputs.manifest.files.iter().any(|e| e.kind == *kind));
        let usable = sources.blockers.is_empty();
        let mut result = json!({
            "ok": usable,
            "blockers": sources.blockers,
            "quest_blockers": sources.quest_blockers,
            "gacha_blockers": sources.gacha_blockers,
        });
        if !usable {
            result["kind"] = json!("missing");
            result["code"] = json!("GAME_DATA_MISSING");
            result["error"] = json!("必要なゲームデータがありません。");
        }
        self.candidate = Some(sources);
        self.status = result.clone();
        Ok(result)
    }
}
