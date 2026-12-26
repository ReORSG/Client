#![forbid(unsafe_code)]
pub mod assets;
#[cfg(target_arch = "wasm32")]
mod platform;
pub mod presentation;
pub mod quest;
pub mod serialization;
pub mod ui;
pub mod video;

pub mod audio;

pub mod api;

#[cfg(all(feature = "contract-tests", target_arch = "wasm32"))]
#[path = "../GameLogic/tests/fixtures/quest_contract.rs"]
mod core_contract;

#[cfg(all(feature = "contract-tests", target_arch = "wasm32"))]
#[wasm_bindgen::prelude::wasm_bindgen]
pub fn verify_core_contract() {
    core_contract::skill_selection_contract();
    core_contract::queue_contract();
    core_contract::random_and_combo_contract();
    core_contract::packed_reference_contract();
    core_contract::damage_contract();
}
