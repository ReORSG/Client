use super::{Outcome, characters::Characters};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn integer(value: &Value) -> Result<i64, &'static str> {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .ok_or("invalid Voice integer")
}

struct Talk {
    start: bool,
    speaker: Value,
    phase: &'static str,
    remaining: f64,
    timeout: f64,
    skip: bool,
}
struct Cutin {
    id: Value,
    request: Value,
    input: Value,
    voice: i64,
    opened: bool,
}

#[derive(Default)]
pub struct QuestVoice {
    action_id: u64,
    last_attack: [Option<Value>; 2],
    talk: Option<Talk>,
    playing: bool,
    events: Vec<Value>,
    cutin_serial: u64,
    cutins: BTreeMap<u64, Cutin>,
}

impl QuestVoice {
    pub(super) fn set_playing(&mut self, playing: bool) {
        self.playing = playing;
    }

    pub(super) fn discard_events(&mut self) {
        self.events.clear();
    }

    pub(super) fn take_events(&mut self) -> Value {
        json!(std::mem::take(&mut self.events))
    }

    pub fn call(&mut self, method: &str, a: &Value, characters: &mut Characters) -> Outcome {
        match method {
            "initializeAction" => {
                if a[1] == false {
                    return Ok(json!(false));
                }
                if a[1] != true || !matches!(a[2].as_str(), Some("normal" | "skill")) {
                    return Err("invalid action initialization");
                }
                let id = a[0]
                    .as_u64()
                    .filter(|id| *id > self.action_id && *id <= 9_007_199_254_740_991)
                    .ok_or("stale action initialization")?;
                characters.reset_voices();
                self.action_id = id;
                Ok(json!(true))
            }
            "numberedVoice" => characters.numbered_voice(&a[0], &a[1], &a[2], integer(&a[3])?),
            "deathVoice" => {
                characters.numbered_voice(&a[0], &a[1], &a[2], super::characters::voice::DEATH)
            }
            "conversationVoice" => characters.conversation_voice(
                &a[0],
                &a[1],
                &a[2],
                a[3].as_bool().ok_or("invalid conversation kind")?,
            ),
            "directVoice" => Ok(a[0]
                .as_str()
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |name| json!({"explicitName":name}))),
            "recordAttack" => self.record_attack(&a[0], characters),
            "clearSpeaker" => self.clear_speaker(&a[0], &a[1], characters),
            "beginTalk" => self.begin_talk(&a[0], &a[1], characters),
            "voicePlaying" => {
                self.set_playing(matches!(a[0].as_u64(), Some(1 | 2)));
                Ok(Value::Null)
            }
            "skipTalk" => {
                if let Some(talk) = &mut self.talk
                    && matches!(talk.phase, "voice" | "after")
                {
                    talk.skip = true;
                    if talk.phase == "after" {
                        talk.remaining = 0.0;
                    }
                }
                Ok(Value::Null)
            }
            "voiceEvents" => Ok(self.take_events()),
            "beginCutin" => self.begin_cutin(&a[0], &a[1], &a[2], characters),
            "cutinVoice" => {
                let id = a[0].as_u64().ok_or("invalid cutin opening")?;
                let cutin = self.cutins.get_mut(&id).ok_or("stale cutin opening")?;
                if cutin.opened {
                    return Err("duplicate cutin opening");
                }
                cutin.opened = true;
                characters.numbered_voice(&cutin.id, &cutin.request, &cutin.input, cutin.voice)
            }
            "finishCutin" => {
                let id = a[0].as_u64().ok_or("invalid cutin completion")?;
                if self.cutins.remove(&id).is_none() {
                    return Err("stale cutin completion");
                }
                Ok(json!({"ready":self.cutins.is_empty()}))
            }
            _ => Err("unknown Quest Voice event"),
        }
    }
    fn record_attack(&mut self, input: &Value, characters: &Characters) -> Outcome {
        let side = match input["side"].as_str() {
            Some("RIGHT") => 0,
            Some("LEFT") => 1,
            _ => return Err("invalid attack side"),
        };
        if !characters.has(&input["id"]) {
            return Err("unknown attacker");
        }
        if !matches!(
            input["kind"].as_str(),
            Some("normal" | "followup" | "skill" | "counter" | "reflection")
        ) {
            return Err("invalid attack event");
        }
        self.last_attack[side] = Some(input.clone());
        Ok(Value::Null)
    }
    fn clear_speaker(&self, tutorial: &Value, players: &Value, characters: &Characters) -> Outcome {
        if tutorial.is_null() {
            return Ok(self.last_attack[0]
                .clone()
                .filter(|v| characters.has(&v["id"]))
                .unwrap_or(Value::Null));
        }
        let id = integer(&tutorial["id"])?;
        let players = players.as_array().ok_or("invalid player list")?;
        let Some(player) = players.iter().find(|p| {
            p["characterId"].as_i64() == Some(id)
                && p["side"] == "RIGHT"
                && characters.has(&p["id"])
        }) else {
            return Ok(Value::Null);
        };
        let mut result = player.clone();
        for (from, to) in [("voice", "explicitName"), ("message", "message")] {
            result[to] = tutorial[from]
                .as_str()
                .filter(|s| !s.is_empty())
                .map_or(Value::Null, |s| json!(s));
        }
        Ok(result)
    }
    fn begin_talk(
        &mut self,
        kind: &Value,
        speaker: &Value,
        characters: &mut Characters,
    ) -> Outcome {
        let start = match kind.as_str() {
            Some("start") => true,
            Some("clear") => false,
            _ => return Err("invalid conversation kind"),
        };
        if self.talk.is_some() {
            return Err("conversation already active");
        }
        self.talk = Some(Talk {
            start,
            speaker: speaker.clone(),
            phase: if start { "show" } else { "plate" },
            remaining: if start { 0.0 } else { 0.5 },
            timeout: if start { 5.0 } else { 7.5 },
            skip: false,
        });
        if !start {
            self.events.push(json!({"kind":"clearPlate"}));
        }
        self.advance(0.0, characters);
        Ok(Value::Null)
    }
    pub fn advance(&mut self, mut seconds: f64, characters: &mut Characters) {
        let Some(mut talk) = self.talk.take() else {
            return;
        };
        loop {
            // Each phase consumes only its remaining presentation time; overflow enters the next phase.
            let elapsed = seconds.min(talk.remaining);
            talk.remaining -= elapsed;
            seconds -= elapsed;
            if talk.remaining > 0.0 {
                break;
            }
            match talk.phase {
                "plate" => {
                    talk.phase = "show";
                    talk.remaining = if characters.has(&talk.speaker["id"]) {
                        0.2
                    } else {
                        0.0
                    };
                    if talk.remaining > 0.0 {
                        self.events.push(json!({"kind":"prepareConversation","speaker":talk.speaker,"hideMenu":true}));
                    }
                }
                "show" => {
                    if characters.has(&talk.speaker["id"]) {
                        let voice = characters.conversation_voice(
                            &talk.speaker["id"],
                            &talk.speaker["request"],
                            &talk.speaker,
                            talk.start,
                        );
                        self.events.push(match voice {
                            Ok(voice) => json!({"kind":"showConversation","speaker":talk.speaker,"voice":voice}),
                            Err(error) => json!({"kind":"voiceError","error":error}),
                        });
                    }
                    talk.phase = "initial";
                    talk.remaining = if talk.start { 1.5 } else { 1.0 };
                }
                "initial" => {
                    talk.phase = "voice";
                }
                "voice" => {
                    if !talk.skip && self.playing && talk.timeout > seconds {
                        talk.timeout -= seconds;
                        break;
                    }
                    if !talk.skip && self.playing {
                        seconds = (seconds - talk.timeout).max(0.0);
                    }
                    talk.phase = "after";
                    talk.remaining = if talk.start || talk.skip { 0.0 } else { 1.0 };
                }
                "after" => {
                    self.events
                        .push(json!({"kind":"conversationComplete","start":talk.start}));
                    return;
                }
                _ => return,
            }
        }
        self.talk = Some(talk);
    }
    fn begin_cutin(
        &mut self,
        id: &Value,
        request: &Value,
        input: &Value,
        characters: &mut Characters,
    ) -> Outcome {
        if !characters.has(id) {
            return Ok(Value::Null);
        }
        if input["skill"].is_null() {
            return if input["reaction"] == true {
                Ok(Value::Null)
            } else {
                Err("Display Skill source is unavailable")
            };
        }
        let skill = &input["skill"];
        if !skill.is_object() {
            return Err("invalid display Skill");
        }
        let reaction = input["reaction"]
            .as_bool()
            .ok_or("reaction classification is required")?;
        if reaction {
            let code = integer(&skill["code"])?;
            let flags = skill["flags"]
                .as_u64()
                .ok_or("reaction flags are required")?;
            if [76, 79].contains(&code) || flags & (1 << 5) != 0 {
                let max = input["maxHp"].as_f64().ok_or("invalid display HP")?;
                let current = input["currentHp"].as_f64().ok_or("invalid display HP")?;
                // Recovery reaction presentation is suppressed when HP_max - HP_current <= 0.
                if max - current <= 0.0 {
                    return Ok(Value::Null);
                }
            }
        }
        let full = !reaction && input["side"] == "RIGHT" && integer(&skill["category"])? == 1;
        let voice = match skill.get("voice") {
            None => 0,
            Some(v) => integer(v)?,
        };
        self.cutin_serial = self
            .cutin_serial
            .checked_add(1)
            .ok_or("cutin ID exhausted")?;
        self.cutins.insert(
            self.cutin_serial,
            Cutin {
                id: id.clone(),
                request: request.clone(),
                input: input.clone(),
                voice,
                opened: false,
            },
        );
        Ok(
            json!({"id":self.cutin_serial,"motion":"skill_in","kind":if full {"full"} else {"mini"},"se":if full {82} else {83}}),
        )
    }
}
