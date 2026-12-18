use serde_json::{Value, json, value::RawValue};
use std::collections::BTreeMap;

const VOLUME_KINDS: [&str; 3] = ["bgm", "se", "voice"];

pub fn parse_volumes(text: &str) -> Result<Value, &'static str> {
    let raw: &RawValue = serde_json::from_str(text).map_err(|_| "invalid_audio_settings_json")?;
    let format_error = "音量設定の形式が不正です。";
    let mut volumes: BTreeMap<String, &RawValue> =
        serde_json::from_str(raw.get()).map_err(|_| format_error)?;
    let mut validated = serde_json::Map::new();
    for kind in VOLUME_KINDS {
        let raw = volumes.remove(kind).ok_or(format_error)?;
        // Parse the decimal directly to binary64, matching JSON.parse before the integer check.
        let value = raw.get().parse::<f64>().map_err(|_| format_error)?;
        if value.fract() != 0.0 || !(0.0..=100.0).contains(&value) {
            return Err(format_error);
        }
        validated.insert(kind.to_owned(), json!(value));
    }
    if !volumes.is_empty() {
        return Err(format_error);
    }
    Ok(Value::Object(validated))
}
