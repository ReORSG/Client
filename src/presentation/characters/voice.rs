use super::Characters;
use crate::presentation::Outcome;
use crate::serialization::value::safe_integer;
use serde_json::{Value, json};

const CONVERSATION_START: i64 = 13;
const CONVERSATION_CLEAR: i64 = 14;
const NORMAL_ATTACK: i64 = 15;
const COMBO_ATTACK: i64 = 16;
const SPECIAL_ATTACK: i64 = 17;
pub(crate) const DEATH: i64 = 21;
pub(crate) const QUEST_VOICE_NUMBERS: [i64; 6] = [
    CONVERSATION_START,
    CONVERSATION_CLEAR,
    NORMAL_ATTACK,
    COMBO_ATTACK,
    SPECIAL_ATTACK,
    DEATH,
];

pub(crate) fn reference(character_id: u32, voice: i64, prologue: bool) -> String {
    let prefix = if prologue { "prologue_char" } else { "vo_char" };
    format!("voice/{prefix}_{character_id:04}_{voice:03}_hca.hca")
}

#[cfg(target_arch = "wasm32")]
const HOME_TAP_VOICES: [i64; 6] = [3, 4, 5, 8, 9, 10];
#[cfg(target_arch = "wasm32")]
const HOME_FIFTH_TAP: u64 = 5;
#[cfg(target_arch = "wasm32")]
const HOME_TENTH_TAP: u64 = 10;
#[cfg(target_arch = "wasm32")]
const HOME_FIFTH_VOICE: i64 = 6;
#[cfg(target_arch = "wasm32")]
const HOME_TENTH_VOICE: i64 = 7;
#[cfg(target_arch = "wasm32")]
const HOME_FULL_AP_VOICE: i64 = 11;
#[cfg(target_arch = "wasm32")]
const HOME_GUILD_BATTLE_VOICE: i64 = 12;

#[cfg(target_arch = "wasm32")]
pub(crate) struct HomeVoice {
    random: game_logic::pseudorandom::Random,
    taps: u64,
}

#[cfg(target_arch = "wasm32")]
impl HomeVoice {
    pub(crate) fn new(seed: u64) -> Self {
        Self {
            random: game_logic::pseudorandom::Random::new(seed),
            taps: 0,
        }
    }
    pub(crate) fn enter(
        &mut self,
        character_number: u32,
        guild_active: bool,
        ap_full: bool,
    ) -> String {
        self.taps = 0;
        let voice = if guild_active {
            HOME_GUILD_BATTLE_VOICE
        } else if ap_full {
            HOME_FULL_AP_VOICE
        } else {
            self.random_voice()
        };
        reference(character_number, voice, false)
    }
    pub(crate) fn tap(&mut self, character_number: u32) -> String {
        self.taps = self.taps.saturating_add(1);
        let voice = match self.taps {
            HOME_FIFTH_TAP => HOME_FIFTH_VOICE,
            HOME_TENTH_TAP => HOME_TENTH_VOICE,
            _ => self.random_voice(),
        };
        reference(character_number, voice, false)
    }
    fn random_voice(&mut self) -> i64 {
        HOME_TAP_VOICES[self.random.next_bounded(HOME_TAP_VOICES.len() as u32) as usize]
    }
}
impl Characters {
    pub fn reset_voices(&mut self) {
        for character in self.values.values_mut() {
            character.previous_voice = -1;
        }
    }
    pub fn normal_attack_voice(&mut self, id: &Value, request: &Value, input: &Value) -> Outcome {
        if !self.has(id) {
            return Ok(Value::Null);
        }
        let combo = input["comboCount"]
            .as_u64()
            .ok_or("invalid attack-start combo")?;
        let tray = input["trayType"]
            .as_u64()
            .ok_or("invalid voice tray type")?;
        // Voice = 16 when pre-hit combo >= 2, otherwise 17 for tray >= 5, else 15.
        let voice = if combo >= 2 {
            COMBO_ATTACK
        } else if tray >= 5 {
            SPECIAL_ATTACK
        } else {
            NORMAL_ATTACK
        };
        self.numbered_voice(id, request, input, voice)
    }
    pub fn numbered_voice(
        &mut self,
        id: &Value,
        request: &Value,
        input: &Value,
        voice: i64,
    ) -> Outcome {
        let Some(character) = self.values.get_mut(&id.to_string()) else {
            return Ok(Value::Null);
        };
        if Some(character.request) != safe_integer(request) || character.consumed {
            return Err("stale voice request");
        }
        match input["side"].as_str() {
            Some("LEFT") => return Ok(Value::Null),
            Some("RIGHT") => {}
            _ => return Err("invalid voice side"),
        }
        if voice <= 0 || character.previous_voice == voice {
            return Ok(Value::Null);
        }
        let character_id = input["characterId"]
            .as_u64()
            .filter(|v| *v < u64::from(u32::MAX))
            .ok_or("invalid voice character ID")?;
        let prologue = input["prologue"].as_bool().ok_or("invalid voice context")?;
        let reference = reference(character_id as u32, voice, prologue);
        // Shared numbered state changes on request, even if decoding or playback later fails.
        character.previous_voice = voice;
        Ok(json!({"voiceNumber":voice,"reference":reference}))
    }
    pub fn conversation_voice(
        &mut self,
        id: &Value,
        request: &Value,
        input: &Value,
        start: bool,
    ) -> Outcome {
        if !self.has(id) {
            return Ok(Value::Null);
        }
        let character = &self.values[&id.to_string()];
        if Some(character.request) != safe_integer(request) || character.consumed {
            return Err("stale voice request");
        }
        if let Some(name) = input["explicitName"].as_str().filter(|s| !s.is_empty()) {
            return Ok(json!({"explicitName":name}));
        }
        self.numbered_voice(
            id,
            request,
            input,
            if start {
                CONVERSATION_START
            } else {
                CONVERSATION_CLEAR
            },
        )
    }
}
