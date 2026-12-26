use super::session::result;
use crate::serialization::value::{is_positive_safe_integer, positive_safe_u64};
use serde_json::{Value, json};

pub fn positive_safe(value: &Value) -> bool {
    positive_safe_u64(value).is_some()
}
pub fn check_request(method: &str, contract: &Value, input: &Value) -> Result<Value, &'static str> {
    if contract["auth"] == "origin" {
        return Err("authentication_origin_required");
    }
    // The sortie success-response discriminator is not yet connected.
    if method == "GuildBattleSortie" {
        return Err("response_contract_pending");
    }
    if !input.is_object() {
        return Err("invalid_request");
    }
    if input.get("access_token").is_some() || input.get("player_id").is_some() {
        return Err("identity_is_session_owned");
    }
    Ok(Value::Null)
}
pub fn payload(contract: &Value, snapshot: &Value, input: &Value) -> Result<Value, &'static str> {
    if snapshot["kind"] == "guest" {
        return Err("explicit_connection_required");
    }
    let mut payload = input.as_object().cloned().ok_or("invalid_request")?;
    if contract["auth"] == "bearer" {
        payload.insert("access_token".into(), snapshot["access_token"].clone());
        payload.insert("player_id".into(), snapshot["player_id"].clone());
    }
    Ok(Value::Object(payload))
}
fn header_failure(
    method: &str,
    status: u16,
    encoding: &Value,
    content_type: &Value,
) -> Option<&'static str> {
    if method == "GuildBattleSortie" && !encoding.is_null() && encoding != "identity" {
        return Some("invalid_response_format");
    }
    if status == 401 {
        return Some("unauthenticated");
    }
    let content_type = content_type.as_str().unwrap_or_default();
    let media_type = content_type
        .split_once(';')
        .map_or(content_type, |(media_type, _)| media_type);
    (!media_type
        .trim()
        .eq_ignore_ascii_case("application/x-protobuf"))
    .then_some("invalid_response_format")
}

pub fn headers(method: &str, status: u16, encoding: &Value, content_type: &Value) -> Value {
    if let Some(kind) = header_failure(method, status, encoding, content_type) {
        let mut error = result(Err(kind));
        error["sent"] = json!(true);
        error["status"] = json!(status);
        error
    } else {
        result(Ok(
            json!({"success":status==200,"decode_error":method!="StartArenaBattle"}),
        ))
    }
}
pub fn dispatch(method: &str, a: &Value) -> Value {
    if method == "headers" {
        return headers(
            a[0].as_str().unwrap_or_default(),
            a[1].as_u64().unwrap_or_default() as u16,
            &a[2],
            &a[3],
        );
    }
    result(match method {
        "origin" => {
            if a[0]["protocol"] != "https:"
                || a[0]["username"] != ""
                || a[0]["password"] != ""
                || a[0]["search"] != ""
                || a[0]["hash"] != ""
                || a[0]["pathname"] != "/"
            {
                Err("invalid_api_origin")
            } else {
                Ok(a[0]["origin"].clone())
            }
        }
        "limits" => {
            if positive_safe(&a[0]) && positive_safe(&a[1]) {
                Ok(Value::Null)
            } else {
                Err("api_limits_required")
            }
        }
        "request" => check_request(a[0].as_str().unwrap_or_default(), &a[1], &a[2]),
        "payload" => payload(&a[0], &a[1], &a[2]),
        _ => Err("unknown_api_policy"),
    })
}

pub struct ResponseBody {
    max: u64,
    bytes: Vec<u8>,
}
impl ResponseBody {
    pub fn new(max: f64) -> Result<Self, &'static str> {
        if !is_positive_safe_integer(max) {
            return Err("response_memory_budget_exceeded");
        }
        Ok(Self {
            max: max as u64,
            bytes: Vec::new(),
        })
    }
    pub fn append(&mut self, bytes: &[u8]) -> Result<(), &'static str> {
        let total = self
            .bytes
            .len()
            .checked_add(bytes.len())
            .filter(|n| *n as u64 <= self.max)
            .ok_or("response_memory_budget_exceeded")?;
        self.bytes
            .try_reserve(total - self.bytes.len())
            .map_err(|_| "response_memory_budget_exceeded")?;
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }
    pub fn take(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.bytes)
    }
}
