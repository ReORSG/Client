use serde_json::{Value, json};

pub fn parse(text: &str, strict: bool) -> Result<Value, &'static str> {
    let parsed = crate::serialization::json::parse::<Value>(text);
    let settings = match parsed {
        Ok(value) if value["schema_version"].as_u64() == Some(1) => value,
        _ if !strict => Value::Null,
        _ => return Err("Quest開始設定の形式が不正です。"),
    };
    let mode = settings["auto_mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "manual" | "auto"));
    let speed = settings["speed_multiplier"]
        .as_u64()
        .filter(|speed| matches!(*speed, 1 | 2 | 4));
    if strict && (mode.is_none() || speed.is_none()) {
        return Err("Quest開始設定のモードまたは速度が不正です。");
    }
    Ok(
        json!({"schema_version":1,"auto_mode":mode.unwrap_or("manual"),"speed_multiplier":speed.unwrap_or(1)}),
    )
}
