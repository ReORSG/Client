use serde_json::{Value, json};

pub(super) fn local_asset_preferences(text: &Value) -> Result<Value, &'static str> {
    let text = text.as_str().ok_or("Invalid local asset configuration")?;
    let mut preferences = serde_json::Map::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or_default().trim_end();
        if line.trim().is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err("Invalid local asset configuration");
        };
        if !matches!(name, "allow_user_asset_override") {
            return Err("Invalid local asset configuration");
        }
        let value = match value.trim() {
            "true" => true,
            "false" => false,
            _ => return Err("Invalid local asset configuration"),
        };
        if preferences.insert(name.to_owned(), json!(value)).is_some() {
            return Err("Duplicate local asset configuration key");
        }
    }
    Ok(Value::Object(preferences))
}

pub(super) fn dictionary_update_settings(text: &Value) -> Result<Value, &'static str> {
    let mut settings = serde_json::Map::new();
    for line in text.as_str().ok_or("Invalid dictionary settings")?.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once(':').ok_or("Invalid dictionary settings")?;
        let value = value.trim();
        let value = match key {
            "auto_update" | "update_asset_dictionary" => match value {
                "true" => json!(true),
                "false" => json!(false),
                _ => return Err("Invalid dictionary update flag"),
            },
            _ => return Err("Invalid dictionary setting"),
        };
        if settings.insert(key.into(), value).is_some() {
            return Err("Duplicate dictionary setting");
        }
    }
    Ok(Value::Object(settings))
}

pub(super) fn operator_dictionary_settings(text: &Value) -> Result<Value, &'static str> {
    let mut settings = serde_json::Map::new();
    for line in text.as_str().ok_or("Invalid operator settings")?.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once(':').ok_or("Invalid operator settings")?;
        let value = match (key, value.trim()) {
            ("schema_version", "2") => json!(2),
            ("update_asset_dictionary" | "auto_update_default", "true") => json!(true),
            ("update_asset_dictionary" | "auto_update_default", "false") => json!(false),
            _ => return Err("Invalid operator setting"),
        };
        if settings.insert(key.into(), value).is_some() {
            return Err("Duplicate operator setting");
        }
    }
    if settings.len() != 3 {
        return Err("Missing operator setting");
    }
    Ok(Value::Object(settings))
}
