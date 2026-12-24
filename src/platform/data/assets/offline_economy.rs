use super::GameAssetsCore;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn validate_quest_placement_changes(
        &self,
        previous: &str,
        proposed: &str,
        state: &str,
        expected: &str,
    ) -> String {
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let revisions = crate::serialization::json::parse(expected)?;
            self.0
                .validate_quest_placement_changes(previous, proposed, &economy, &revisions)
        })();
        crate::platform::response(result)
    }
    pub fn saved_quest_follower_rank_ids(
        &self,
        text: &str,
        state: &str,
        party_id: Option<u32>,
    ) -> String {
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let placement = crate::quest::party_storage::SavedPlacementCollection::parse(text)?;
            Ok(serde_json::json!(
                placement.follower_rank_ids(party_id, &economy)?
            ))
        })();
        crate::platform::response(result)
    }
    pub fn project_saved_quest_placement(
        &self,
        text: &str,
        state: &str,
        party_id: Option<u32>,
        ranks: &str,
        expected: Option<String>,
    ) -> String {
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let ranks = crate::serialization::json::parse(ranks)?;
            let expected = expected
                .as_deref()
                .map(crate::serialization::json::parse)
                .transpose()?;
            self.0.project_saved_quest_placement(
                text,
                &economy,
                party_id,
                &ranks,
                expected.as_ref(),
            )
        })();
        crate::platform::response(result)
    }
    pub fn gacha_ready(&self, kind: &str, id: u32) -> String {
        self.0.gacha_ready(kind, id).to_string()
    }
    pub fn gacha_button_names(&self) -> Vec<String> {
        crate::assets::gacha_source::button_names()
            .map(str::to_owned)
            .collect()
    }
    pub fn gacha_button_draw(&self, name: &str, knight_points: f64) -> String {
        use crate::assets::gacha_source::Currency;
        let result = crate::assets::gacha_source::button_draw(name)
            .ok_or_else(|| "Invalid Gacha button name".to_owned())
            .and_then(|(kind, draws)| {
                let (draws, item_id, cost) = if kind == "rare" {
                    let (item, cost) = Currency::HolyStone.cost(draws)?;
                    (draws, item, cost)
                } else {
                    if !(0.0..=crate::serialization::value::MAX_SAFE_INTEGER as f64).contains(&knight_points)
                        || knight_points.fract() != 0.0 {
                        return Err("Invalid Knight Point balance".to_owned());
                    }
                    let draws = Currency::knight_point_draws(knight_points as u64);
                    let (item, cost) = if draws == 0 { (3, 0) } else { Currency::KnightPoint.cost(draws)? };
                    (draws, item, cost)
                };
                Ok(serde_json::json!({"kind":kind,"id":0,"draws":draws,"item_id":item_id,"cost":cost}))
            });
        crate::platform::response(result)
    }
    pub fn gacha_draw_input(&self, kind: &str, id: u32, awards: &str) -> String {
        let result = crate::serialization::json::parse::<Option<Vec<u32>>>(awards)
            .and_then(|awards| self.0.gacha_draw_input(kind, id, awards.as_deref()));
        crate::platform::response(result)
    }
    pub fn gacha_draw(&self, kind: &str, id: u32, count: u32, seed: &str) -> String {
        let result = serde_json::from_value::<crate::quest::data::U64Decimal>(
            serde_json::Value::String(seed.into()),
        )
        .map_err(|error| error.to_string())
        .and_then(|seed| self.0.gacha_draw(kind, id, count, seed.0));
        crate::platform::response(result)
    }
    pub fn initial_economy_state(&self) -> String {
        crate::platform::response(self.0.initial_economy_state())
    }
    pub fn random_quest_helpers(
        &self,
        collections: &str,
        names: Vec<String>,
        seed: &str,
        quest_id: Option<u32>,
    ) -> String {
        let result = (|| {
            let collections = crate::serialization::json::parse(collections)?;
            let seed: crate::quest::data::U64Decimal =
                serde_json::from_value(serde_json::Value::String(seed.into()))
                    .map_err(|error| error.to_string())?;
            self.0.random_quest_helpers(
                &collections,
                &Self::name_collections(names),
                seed.0,
                quest_id,
            )
        })();
        crate::platform::response(result)
    }
    pub fn initial_ownership_rank_ids(&self, mode: &str) -> String {
        let result = crate::serialization::json::parse(mode)
            .and_then(|mode| self.0.initial_ownership_rank_ids(mode))
            .and_then(|ids| serde_json::to_value(ids).map_err(|error| error.to_string()));
        crate::platform::response(result)
    }
    pub fn prepare_initial_ownership(&self, mode: &str, collections: &str) -> String {
        let result = (|| {
            let mode = crate::serialization::json::parse(mode)?;
            let collections = crate::serialization::json::parse(collections)?;
            let payload = self.0.prepare_initial_ownership(mode, &collections)?;
            serde_json::to_value(payload).map_err(|error| error.to_string())
        })();
        crate::platform::response(result)
    }
    pub fn prepare_initial_ownership_after_reset(
        &self,
        mode: &str,
        collections: &str,
        state: &str,
    ) -> String {
        let result = (|| {
            let mode = crate::serialization::json::parse(mode)?;
            let collections = crate::serialization::json::parse(collections)?;
            let state = crate::serialization::json::parse_value(state)?;
            let payload =
                self.0
                    .prepare_initial_ownership_after_reset(mode, &collections, Some(&state))?;
            serde_json::to_value(payload).map_err(|error| error.to_string())
        })();
        crate::platform::response(result)
    }
    pub fn prepare_ownership_reset(
        &self,
        state: &str,
        placement: &str,
        collections: &str,
    ) -> String {
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let collections = crate::serialization::json::parse(collections)?;
            let payload = self
                .0
                .prepare_ownership_reset(&economy, placement, &collections)?;
            serde_json::to_value(payload).map_err(|error| error.to_string())
        })();
        crate::platform::response(result)
    }
    pub fn prepare_placement_reset(
        &self,
        state: &str,
        placement: &str,
        collections: &str,
    ) -> String {
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let collections = crate::serialization::json::parse(collections)?;
            let payload = self
                .0
                .prepare_placement_reset(&economy, placement, &collections)?;
            serde_json::to_value(payload).map_err(|error| error.to_string())
        })();
        crate::platform::response(result)
    }
    pub fn item_balances(&self, state: &str) -> String {
        let result =
            crate::serialization::json::parse(state).and_then(|state| self.0.item_balances(&state));
        crate::platform::response(result)
    }
    pub fn normalize_initial_inventory(&self, state: &str, placement: Option<String>) -> String {
        crate::platform::response(crate::serialization::json::parse_value(state).and_then(
            |state| {
                self.0
                    .normalize_initial_inventory(&state, placement.as_deref())
            },
        ))
    }
    pub fn prepare_owned_followers(&self, state: &str, selection: &str, ranks: &str) -> String {
        let result = (|| {
            let state = crate::serialization::json::parse_value(state)?;
            let selection = crate::serialization::json::parse(selection)?;
            let ranks = crate::serialization::json::parse(ranks)?;
            self.0.prepare_owned_followers(&state, &selection, &ranks)
        })();
        crate::platform::response(result)
    }
    pub fn home_progress(&self, state: &str, collections: Vec<String>) -> String {
        crate::platform::response(crate::serialization::json::parse(state).and_then(|state| {
            self.0
                .home_progress(&state, &Self::name_collections(collections))
        }))
    }
    pub fn offline_item_label(&self, id: u32) -> String {
        self.0.offline_item_label(id)
    }
    pub fn offline_item_icon_filename(&self, id: u32) -> Option<String> {
        self.0.offline_item_icon_filename(id)
    }
    pub fn character_icon_filenames(&self, id: u32) -> Vec<String> {
        self.0.character_icon_filenames(id)
    }
}

#[wasm_bindgen]
pub fn gacha_catalog_quote(input: &str) -> String {
    use crate::quest::gacha_storage::{catalog_quote_capacity, error_code};
    let result = crate::serialization::json::parse_value(input)
        .and_then(|input| catalog_quote_capacity(&input).map_err(str::to_owned));
    if let Err(error) = &result
        && let Some(code) = error_code(error)
    {
        return serde_json::json!({"ok":false,"error":error,"code":code}).to_string();
    }
    crate::platform::response(result)
}
