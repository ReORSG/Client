use serde_json::{Value, json, value::RawValue};
use std::collections::BTreeMap;

const VOLUME_KINDS: [&str; 3] = ["bgm", "se", "voice"];
const MAX_VOLUME_PERCENT: u8 = 100;

pub fn parse_volumes(text: &str) -> Result<Value, &'static str> {
    if !text.trim_start().starts_with('{') {
        return parse_yaml_volumes(text);
    }
    let raw: &RawValue = serde_json::from_str(text).map_err(|_| "invalid_audio_settings_json")?;
    let format_error = "音量設定の形式が不正です。";
    let mut volumes: BTreeMap<String, &RawValue> =
        serde_json::from_str(raw.get()).map_err(|_| format_error)?;
    let mut validated = serde_json::Map::new();
    for kind in VOLUME_KINDS {
        let raw = volumes.remove(kind).ok_or(format_error)?;
        // Parse the decimal directly to binary64, matching JSON.parse before the integer check.
        let value = raw.get().parse::<f64>().map_err(|_| format_error)?;
        if value.fract() != 0.0 || !(0.0..=f64::from(MAX_VOLUME_PERCENT)).contains(&value) {
            return Err(format_error);
        }
        validated.insert(kind.to_owned(), json!(value));
    }
    if !volumes.is_empty() {
        return Err(format_error);
    }
    Ok(Value::Object(validated))
}

fn parse_yaml_volumes(text: &str) -> Result<Value, &'static str> {
    let invalid = "音量設定の形式が不正です。";
    let mut volumes = serde_json::Map::new();
    let mut indent = None;
    for line in text.trim_start_matches('\u{feff}').lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let content = line.trim_start_matches(' ');
        let spaces = line.len() - content.len();
        if content.starts_with('\t') || *indent.get_or_insert(spaces) != spaces {
            return Err(invalid);
        }
        let line = content.trim_end();
        let (key, value) = line.split_once(':').ok_or(invalid)?;
        if !VOLUME_KINDS.contains(&key) || !value.starts_with([' ', '\t']) {
            return Err(invalid);
        }
        let value = if let Some((value, _)) = value.split_once('#') {
            if !value.ends_with([' ', '\t']) {
                return Err(invalid);
            }
            value
        } else {
            value
        }
        .trim();
        let value: u8 = value.parse().map_err(|_| invalid)?;
        if value > MAX_VOLUME_PERCENT || volumes.insert(key.into(), json!(value)).is_some() {
            return Err(invalid);
        }
    }
    if volumes.len() != VOLUME_KINDS.len() {
        return Err(invalid);
    }
    Ok(Value::Object(volumes))
}
