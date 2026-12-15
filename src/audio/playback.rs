use scene_logic::audio::{AudioError, EffectCommand, OwnedAudio, Token, Track, Volume};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn next_generation(current: u64, error: &'static str) -> Result<u64, &'static str> {
    current
        .checked_add(1)
        .filter(|next| *next <= MAX_JS_SAFE_INTEGER)
        .ok_or(error)
}

fn same_bgm(current: &Value, candidate: &Value) -> bool {
    // Scene BGM loops and both recordings use the current mixer volume.
    // Compare at unity gain so a settings change never restarts the recording.
    let track = |content_id| Track {
        content_id,
        looped: true,
        volume: Volume::percent(100).expect("valid volume"),
    };
    match (current.as_str(), candidate.as_str()) {
        (Some(current), Some(candidate)) => track(current) == track(candidate),
        _ => current == candidate,
    }
}

struct Playback {
    kind: String,
    hash: Value,
    effect: Option<Token>,
}
pub struct Mixer {
    volumes: BTreeMap<String, f64>,
    active: BTreeMap<u64, Playback>,
    serial: u64,
    epoch: u64,
    bgm: Option<u64>,
    pending: Option<Value>,
    effects: OwnedAudio,
}
impl Default for Mixer {
    fn default() -> Self {
        Self {
            volumes: ["bgm", "se", "voice", "video"]
                .into_iter()
                .map(|s| (s.to_owned(), 1.0))
                .collect(),
            active: BTreeMap::new(),
            serial: 0,
            epoch: 0,
            bgm: None,
            pending: None,
            effects: OwnedAudio::default(),
        }
    }
}
impl Mixer {
    fn stop(&mut self, id: u64) {
        if let Some(token) = self.active.remove(&id).and_then(|playback| playback.effect) {
            self.effects.release_effect(token);
        }
        if self.bgm == Some(id) {
            self.bgm = None;
        }
    }

    fn begin(&mut self, kind: &str, hash: &Value, running: bool) -> Result<Value, &'static str> {
        let volume = *self.volumes.get(kind).ok_or("Invalid audio category")?;
        let mut stop = None;
        if kind == "bgm" {
            if self
                .bgm
                .and_then(|id| self.active.get(&id))
                .is_some_and(|p| same_bgm(&p.hash, hash))
                || self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| same_bgm(pending, hash))
            {
                return Ok(json!({"duplicate":true}));
            }
            stop = self.bgm;
            if let Some(id) = stop {
                self.stop(id);
            }
            self.pending = Some(hash.clone());
        }
        if !running {
            return Ok(json!({"permission_pending":true,"pending":kind=="bgm","stop":stop}));
        }
        self.serial = next_generation(self.serial, "Audio request generation exhausted")?;
        let id = self.serial;
        let effect = if kind == "se" {
            if !self
                .active
                .values()
                .any(|playback| playback.effect.is_some())
            {
                self.effects
                    .begin_scene()
                    .map_err(|_| "Audio effect generation exhausted")?;
            }
            let reference = hash
                .as_str()
                .map_or_else(|| hash.to_string(), str::to_owned);
            match self
                .effects
                .reserve_effect(self.effects.generation(), id, reference)
            {
                Ok(EffectCommand::Load { token, .. }) => Some(token),
                Err(AudioError::EffectLimit) => return Ok(json!({"dropped":true})),
                _ => return Err("Invalid audio effect reservation"),
            }
        } else {
            None
        };
        if kind == "bgm" {
            self.pending = None;
        }
        self.active.insert(
            id,
            Playback {
                kind: kind.to_owned(),
                hash: hash.clone(),
                effect,
            },
        );
        if kind == "bgm" {
            self.bgm = Some(id);
        }
        Ok(json!({"id":id,"epoch":self.epoch,"volume":volume,"stop":stop}))
    }
    fn transition(&mut self, next_bgm: &Value, silence: bool) -> Result<Vec<u64>, &'static str> {
        self.epoch = next_generation(self.epoch, "Audio epoch exhausted")?;
        self.effects
            .begin_scene()
            .map_err(|_| "Audio effect generation exhausted")?;
        let changes_bgm = |hash: Option<&Value>| {
            silence || (!next_bgm.is_null() && !hash.is_some_and(|hash| same_bgm(hash, next_bgm)))
        };
        if next_bgm.is_null() || changes_bgm(self.pending.as_ref()) {
            self.pending = None;
        }
        Ok(self
            .active
            .iter()
            .filter(|(_, playback)| playback.kind != "bgm" || changes_bgm(Some(&playback.hash)))
            .map(|(id, _)| *id)
            .collect())
    }

    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        let id = a[0].as_u64().unwrap_or_default();
        match method {
            "begin" => self.begin(
                a[0].as_str().ok_or("Invalid audio category")?,
                &a[1],
                a[2] == true,
            ),
            "volume" | "volumePercent" => {
                let kind = a[0].as_str().ok_or("Invalid audio volume")?;
                let volume = if method == "volumePercent" {
                    a[1].as_u64()
                        .and_then(|value| u8::try_from(value).ok())
                        .and_then(Volume::percent)
                        .map(Volume::gain)
                } else {
                    a[1].as_f64().filter(|value| (0.0..=1.0).contains(value))
                }
                .ok_or("Invalid audio volume")?;
                *self.volumes.get_mut(kind).ok_or("Invalid audio volume")? = volume;
                Ok(json!(volume))
            }
            "transition" => Ok(json!(self.transition(&a[0], a[1] == true)?)),
            "current" => {
                Ok(json!(self.active.get(&id).is_some_and(
                    |p| p.kind == "bgm" || a[1].as_u64() == Some(self.epoch)
                )))
            }
            "effectReady" => {
                let Some(token) = self.active.get(&id).and_then(|playback| playback.effect) else {
                    return Ok(json!(false));
                };
                Ok(json!(matches!(
                    self.effects.finish_effect(token, true),
                    Ok(EffectCommand::Play { .. })
                )))
            }
            "stop" => {
                self.stop(id);
                Ok(Value::Null)
            }
            "clearPending" => {
                self.pending = None;
                Ok(Value::Null)
            }
            _ => Err("Unknown audio playback operation"),
        }
    }
}
