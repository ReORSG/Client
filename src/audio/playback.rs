use scene_logic::audio::{
    AudioError, BgmCommand, EffectCommand, OwnedAudio, OwnedTrack, SceneMusic, Token, Volume,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn next_generation(current: u64, error: &'static str) -> Result<u64, &'static str> {
    current
        .checked_add(1)
        .filter(|next| *next <= MAX_JS_SAFE_INTEGER)
        .ok_or(error)
}

fn music_track(hash: &Value) -> OwnedTrack {
    // Scene BGM loops and both recordings use the current mixer volume.
    // Compare at unity gain so a settings change never restarts the recording.
    OwnedTrack {
        content_id: hash.to_string(),
        looped: true,
        volume: Volume::percent(100).expect("valid volume"),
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
    music: OwnedAudio,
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
            music: OwnedAudio::default(),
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
            self.music.silence();
        }
    }

    fn clear_pending_music(&mut self) {
        self.pending = None;
        if self.bgm.is_none() {
            self.music.silence();
        }
    }

    fn begin(&mut self, kind: &str, hash: &Value, running: bool) -> Result<Value, &'static str> {
        let volume = *self.volumes.get(kind).ok_or("Invalid audio category")?;
        let mut stop = None;
        if kind == "bgm" {
            if self.pending.as_ref() == Some(hash) {
                return Ok(json!({"duplicate":true}));
            }
            if self.bgm.is_none() {
                // The host has no current player to retain after a suspended switch.
                self.music.silence();
            }
            let token = self
                .music
                .prepare_bgm(music_track(hash))
                .map_err(|_| "Invalid BGM reservation")?;
            match self
                .music
                .finish_bgm(token, running)
                .map_err(|_| "Invalid BGM reservation")?
            {
                BgmCommand::Keep => return Ok(json!({"duplicate":true})),
                BgmCommand::Start(_) | BgmCommand::AwaitPermission => {}
                BgmCommand::Stop => return Err("Invalid BGM reservation"),
            }
            stop = self.bgm.take();
            if let Some(id) = stop {
                self.stop(id);
            }
            self.pending = (!running).then(|| hash.clone());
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
        let change = if silence {
            SceneMusic::Silence
        } else if next_bgm.is_null() {
            SceneMusic::Keep
        } else {
            SceneMusic::Track(next_bgm)
        };
        if !change.keeps_pending(self.pending.as_ref()) {
            self.clear_pending_music();
        }
        Ok(self
            .active
            .iter()
            .filter(|(_, playback)| playback.kind != "bgm" || change.stops_playing(&playback.hash))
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
                self.clear_pending_music();
                Ok(Value::Null)
            }
            _ => Err("Unknown audio playback operation"),
        }
    }
}
