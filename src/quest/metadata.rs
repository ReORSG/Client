use super::data::EnemyData;
use std::collections::BTreeMap;

pub(crate) struct Metadata(BTreeMap<String, EnemyData>);

impl Metadata {
    pub(super) fn from_quest(quest: &serde_json::Value) -> Result<Self, String> {
        serde::Deserialize::deserialize(&quest["enemy_status"])
            .map(Self)
            .map_err(|error| format!("Invalid Quest enemy definition: {error}"))
    }

    pub(super) fn enemy(&self, id: u32) -> Option<&EnemyData> {
        self.0.get(&id.to_string())
    }
}
