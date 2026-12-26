use serde_json::{Value, json};

pub(crate) const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub type Outcome = Result<Value, &'static str>;

pub fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|v| v.is_finite())
}
pub fn integer(value: &Value) -> Option<f64> {
    number(value).filter(|v| v.fract() == 0.0)
}
pub fn safe_integer(value: &Value) -> Option<f64> {
    integer(value).filter(|v| v.abs() <= MAX_SAFE_INTEGER as f64)
}

pub(crate) fn safe_u64(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&v| v <= MAX_SAFE_INTEGER)
}

pub(crate) fn incrementable_safe_u64(value: &Value) -> Option<u64> {
    value.as_u64().filter(|&v| v < MAX_SAFE_INTEGER)
}

pub(crate) fn positive_safe_u64(value: &Value) -> Option<u64> {
    safe_u64(value).filter(|&v| v > 0)
}

pub(crate) fn is_positive_safe_integer(value: f64) -> bool {
    (1.0..=MAX_SAFE_INTEGER as f64).contains(&value) && value.fract() == 0.0
}

pub fn response(outcome: Outcome) -> String {
    match outcome {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(error) => json!({"ok": false, "error": error}),
    }
    .to_string()
}
