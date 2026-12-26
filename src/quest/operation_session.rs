use crate::serialization::value::{MAX_SAFE_INTEGER, Outcome, safe_u64};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};

pub const LOCAL_SESSION_IDLE_TIMEOUT_MS: u64 = 60 * 60 * 1000;
const SESSION_ID_HEX_LENGTH: usize = 32;
const SESSION_FIELD_COUNT: usize = 6;
const INVALID: &str = "端末内操作セッションの保存情報が不正です。";
const CHANGED: &str = "操作セッションが変更されました。最新の状態を確認してください。";
const CLOCK_REVERSED: &str = "端末時計が逆行しています。時刻を確認してください。";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Idle,
    Active,
    Draining,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct Session {
    #[serde(
        serialize_with = "serialize_session_id",
        deserialize_with = "deserialize_session_id"
    )]
    owner_id: Option<String>,
    session_generation: u64,
    expires_at_ms: u64,
    last_observed_ms: u64,
    phase: Phase,
    #[serde(
        serialize_with = "serialize_session_id",
        deserialize_with = "deserialize_session_id"
    )]
    handoff_target_id: Option<String>,
}

fn serialize_session_id<S: Serializer>(
    id: &Option<String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match id {
        Some(id) => serializer.serialize_str(id),
        None => serializer.serialize_u32(0),
    }
}

fn deserialize_session_id<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    match value {
        Value::Number(number) if number.as_u64() == Some(0) => Ok(None),
        Value::String(id) if valid_id(&id) => Ok(Some(id)),
        _ => Err(serde::de::Error::custom(INVALID)),
    }
}

impl Session {
    fn initial() -> Self {
        Self {
            owner_id: None,
            session_generation: 0,
            expires_at_ms: 0,
            last_observed_ms: 0,
            phase: Phase::Idle,
            handoff_target_id: None,
        }
    }

    fn read(value: &Value) -> Result<Self, &'static str> {
        if value
            .as_object()
            .is_none_or(|object| object.len() != SESSION_FIELD_COUNT)
        {
            return Err(INVALID);
        }
        let session = Self::deserialize(value).map_err(|_| INVALID)?;
        if [
            session.session_generation,
            session.expires_at_ms,
            session.last_observed_ms,
        ]
        .into_iter()
        .any(|value| value > MAX_SAFE_INTEGER)
            || session.owner_id.as_deref().is_some_and(|id| !valid_id(id))
            || session
                .handoff_target_id
                .as_deref()
                .is_some_and(|id| !valid_id(id))
        {
            return Err(INVALID);
        }
        let consistent = match session.phase {
            Phase::Idle => {
                session.owner_id.is_none()
                    && session.handoff_target_id.is_none()
                    && session.expires_at_ms == 0
            }
            Phase::Active => {
                session.owner_id.is_some()
                    && session.handoff_target_id.is_none()
                    && session.session_generation > 0
                    && session
                        .last_observed_ms
                        .checked_add(LOCAL_SESSION_IDLE_TIMEOUT_MS)
                        == Some(session.expires_at_ms)
            }
            Phase::Draining => {
                session.owner_id.is_some()
                    && session.handoff_target_id.is_some()
                    && session.session_generation > 0
                    && session.expires_at_ms > 0
            }
        };
        if !consistent {
            return Err(INVALID);
        }
        Ok(session)
    }

    fn verify_clock(&self, now: u64) -> Result<(), &'static str> {
        if now < self.last_observed_ms {
            return Err(CLOCK_REVERSED);
        }
        Ok(())
    }

    fn verify_active(&self, owner: &str, generation: u64, now: u64) -> Result<(), &'static str> {
        self.verify_clock(now)?;
        if self.phase != Phase::Active
            || self.owner_id.as_deref() != Some(owner)
            || self.session_generation != generation
            || now >= self.expires_at_ms
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn verify_confirmation(&self, expected: &Self) -> Result<(), &'static str> {
        if self.owner_id != expected.owner_id
            || self.session_generation != expected.session_generation
            || self.phase != expected.phase
            || self.handoff_target_id != expected.handoff_target_id
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn observe_activity(&mut self, now: u64) -> Result<(), &'static str> {
        // The inactivity deadline equals the accepted observation time plus the idle timeout.
        let expires = now
            .checked_add(LOCAL_SESSION_IDLE_TIMEOUT_MS)
            .filter(|&value| value <= MAX_SAFE_INTEGER)
            .ok_or(INVALID)?;
        self.last_observed_ms = now;
        self.expires_at_ms = expires;
        Ok(())
    }

    fn acquire(&mut self, owner: &str, now: u64) -> Result<(), &'static str> {
        self.verify_clock(now)?;
        self.session_generation = self
            .session_generation
            .checked_add(1)
            .filter(|&value| value <= MAX_SAFE_INTEGER)
            .ok_or(INVALID)?;
        self.observe_activity(now)?;
        self.phase = Phase::Active;
        self.owner_id = Some(owner.to_owned());
        self.handoff_target_id = None;
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == SESSION_ID_HEX_LENGTH
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn dispatch(method: &str, args: &Value) -> Outcome {
    if method == "initial" {
        return Ok(json!(Session::initial()));
    }
    if matches!(method, "readInvalid" | "resetInvalid") {
        // Explicit recovery of a rejected control record preserves its generation
        // and clock boundary without interpreting the old session format.
        if Session::read(&args[0]).is_ok() {
            return Err(CHANGED);
        }
        let generation = safe_u64(&args[0]["session_generation"]).ok_or(INVALID)?;
        let observed = safe_u64(&args[0]["last_observed_ms"]).ok_or(INVALID)?;
        if method == "readInvalid" {
            return Ok(args[0].clone());
        }
        if args[0] != args[3] {
            return Err(CHANGED);
        }
        let owner = args[1].as_str().filter(|id| valid_id(id)).ok_or(INVALID)?;
        let now = safe_u64(&args[2]).ok_or(INVALID)?;
        let mut session = Session::initial();
        session.session_generation = generation;
        session.last_observed_ms = observed;
        session.acquire(owner, now)?;
        return Ok(json!(session));
    }
    let mut session = Session::read(&args[0])?;
    if method == "read" {
        return Ok(json!(session));
    }
    let owner = args[1].as_str().filter(|id| valid_id(id)).ok_or(INVALID)?;
    let now = safe_u64(&args[2]).ok_or(INVALID)?;
    session.verify_clock(now)?;
    match method {
        "check" | "activity" => {
            session.verify_active(owner, safe_u64(&args[3]).ok_or(INVALID)?, now)?;
            if method == "activity" {
                session.observe_activity(now)?;
            }
        }
        "acquireIdle" => {
            if session.phase != Phase::Idle {
                return Err(CHANGED);
            }
            session.acquire(owner, now)?;
        }
        "beginHandoff" => {
            session.verify_confirmation(&Session::read(&args[3])?)?;
            if session.phase != Phase::Active
                || session.session_generation == MAX_SAFE_INTEGER
                || (session.phase == Phase::Active
                    && session.owner_id.as_deref() == Some(owner)
                    && now < session.expires_at_ms)
            {
                return Err(CHANGED);
            }
            session.phase = Phase::Draining;
            session.handoff_target_id = Some(owner.to_owned());
            session.last_observed_ms = now;
        }
        "retargetHandoff" => {
            // Retargeting a stranded drain follows recovery at the same lock boundary as completion.
            session.verify_confirmation(&Session::read(&args[3])?)?;
            if session.phase != Phase::Draining || session.session_generation == MAX_SAFE_INTEGER {
                return Err(CHANGED);
            }
            session.handoff_target_id = Some(owner.to_owned());
            session.last_observed_ms = now;
        }
        "finishHandoff" => {
            // The storage adapter must hold the existing operation locks and verify recovery before calling this transition.
            session.verify_confirmation(&Session::read(&args[3])?)?;
            if session.phase != Phase::Draining
                || session.handoff_target_id.as_deref() != Some(owner)
            {
                return Err(CHANGED);
            }
            session.acquire(owner, now)?;
        }
        _ => return Err(INVALID),
    }
    Ok(json!(session))
}
