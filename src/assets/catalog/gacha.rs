use super::Catalog;
use crate::assets::gacha_source;
use serde_json::{Value, json};

impl Catalog {
    pub fn gacha_ready(&self, kind: &str, id: u32) -> Value {
        if !["rare", "normal"].contains(&kind) || id != 0 {
            return json!({"ok":false,"kind":"not_in_scope"});
        }
        let path = format!("./assets/gacha/gacha_{kind}_0.json");
        let blockers = self
            .candidate
            .as_ref()
            .and_then(|candidate| candidate.gacha_blockers.get(&path));
        if let Some(failure) = self.status["failures"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|failure| failure["path"] == path)
        {
            let mut readiness = failure.clone();
            readiness["blockers"] = json!(blockers);
            return readiness;
        }
        if let Some(blockers) = blockers
            && self.candidate.as_ref().is_some_and(|candidate| {
                candidate.blockers.iter().all(|reason| {
                    !matches!(
                        reason.as_str(),
                        "missing_character_csv" | "missing_offline_item_csv"
                    )
                })
            })
            && !blockers.iter().any(|reason| reason.starts_with("missing_"))
            && let Some(diagnostic) = blockers
                .iter()
                .find(|reason| reason.starts_with("invalid_gacha"))
        {
            return json!({"ok":false,"kind":"invalid_published_data","path":path,"diagnostic":diagnostic,"blockers":blockers,
                "error":"配布元のガチャデータに不正があります。配布元の修正が必要です。"});
        }
        match self.gacha_table(kind, id) {
            Ok(_) => json!({"ok":true,"path":path}),
            Err(error) => json!({"ok":false,"kind":"unavailable","path":path,"error":error,
                "blockers":blockers}),
        }
    }

    pub fn gacha_draw_input(
        &self,
        kind: &str,
        id: u32,
        awards: Option<&[u32]>,
    ) -> Result<Value, String> {
        let (table, hash, currency) = self.gacha_table(kind, id)?;
        if awards.is_some_and(|ids| ids.iter().any(|id| !table.contains_character(*id))) {
            return Err("Offline draw includes a CharacterID outside the verified table".into());
        }
        Ok(json!({"table":table,"table_sha256":hash,"currency":currency}))
    }

    pub fn gacha_draw(&self, kind: &str, id: u32, count: u32, seed: u64) -> Result<Value, String> {
        let (table, hash, currency) = self.gacha_table(kind, id)?;
        let awards = table.draw(currency, count, seed)?;
        Ok(json!({"character_ids":awards,"table_sha256":hash,
            "table_path":format!("./assets/gacha/gacha_{kind}_{id}.json")}))
    }

    fn gacha_table(
        &self,
        kind: &str,
        id: u32,
    ) -> Result<(&gacha_source::Table, &str, gacha_source::Currency), String> {
        if !matches!(kind, "rare" | "normal") || id != 0 {
            return Err("Offline draw table is outside the supported scope".into());
        }
        let sources = self
            .candidate
            .as_ref()
            .ok_or("Verified offline draw data is unavailable")?;
        let path = format!("./assets/gacha/gacha_{kind}_{id}.json");
        let blockers = sources
            .gacha_blockers
            .get(&path)
            .ok_or("Offline draw table is unavailable")?;
        if let Some(reason) = blockers.first() {
            return Err(format!("Offline draw table is unavailable: {reason}"));
        }
        let table = sources
            .gacha_tables
            .get(&path)
            .ok_or("Offline draw table is unavailable")?;
        let hash = sources
            .gacha_table_fingerprints
            .get(&path)
            .ok_or("Offline draw table fingerprint is unavailable")?;
        let (currency, _) = gacha_source::identity(&path)?;
        Ok((table, hash, currency))
    }
}
