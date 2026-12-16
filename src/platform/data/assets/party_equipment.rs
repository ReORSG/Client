use super::GameAssetsCore;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
impl GameAssetsCore {
    pub fn prepare_quest_placement_and_equipment(
        &self,
        previous: &str,
        proposed: &str,
        state: &str,
        expected: &str,
        edits: &str,
    ) -> String {
        use crate::quest::party_equipment::EquipmentEdit;
        let result = (|| {
            let economy = crate::serialization::json::parse_value(state)?;
            let revisions = crate::serialization::json::parse(expected)?;
            let edits = crate::serialization::json::parse::<Vec<EquipmentEdit>>(edits)?;
            self.0.prepare_quest_placement_and_equipment(
                previous, proposed, &economy, &revisions, &edits,
            )
        })();
        crate::platform::response(result)
    }
}
