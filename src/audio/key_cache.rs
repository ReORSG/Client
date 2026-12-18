use serde_json::{Value, json};

fn normalize(text: &str) -> Value {
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(|v| v["schema_version"] == 1 && v["entries"].is_object())
        .unwrap_or_else(|| json!({"schema_version":1,"entries":{}}))
}

pub fn dispatch(method: &str, args: &Value) -> Result<Value, &'static str> {
    let text = |index: usize| args[index].as_str().ok_or("Invalid audio cache arguments");
    match method {
        "id" => Ok(json!(format!(
            "{}.{}",
            crate::serialization::base64url::encode(text(0)?.as_bytes()),
            text(1)?
        ))),
        "normalize" => Ok(normalize(text(0)?)),
        "select" => {
            let entry = &args[0]["entries"][text(1)?];
            let key = entry["key_decimal"].as_str().unwrap_or("");
            let decimal = key == "0"
                || (key.starts_with(|c: char| ('1'..='9').contains(&c))
                    && key.bytes().all(|c| c.is_ascii_digit()));
            Ok(json!(
                if entry["filename"] == args[2] && entry["sha256"] == args[3] && decimal {
                    key
                } else {
                    ""
                }
            ))
        }
        "update" => {
            let mut cache = args[0].clone();
            let entries = cache["entries"]
                .as_object_mut()
                .ok_or("Invalid audio cache")?;
            let id = text(1)?;
            if args[4].as_str().is_some_and(|key| !key.is_empty()) {
                entries.insert(
                    id.to_owned(),
                    json!({"filename":args[2],"sha256":args[3],"key_decimal":args[4]}),
                );
            } else {
                if entries.get(id).map(|v| &v["key_decimal"]) != Some(&args[5]) {
                    return Ok(Value::Null);
                }
                entries.remove(id);
            }
            Ok(cache)
        }
        _ => Err("Unknown audio cache operation"),
    }
}
