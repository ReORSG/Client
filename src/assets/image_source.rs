use scene_logic::asset::{AssetPath, ImageSource, PathUse};
use serde_json::{Value, json};

pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "select_external" => {
            let candidates: Vec<_> = a[0]
                .as_array()
                .ok_or("Invalid atlas candidates")?
                .iter()
                .map(|v| v.as_str().ok_or("Invalid atlas candidate"))
                .collect::<Result<_, _>>()?;
            let path = scene_logic::atlas::select_texture(candidates)
                .map_err(|_| "External atlas reference is unresolved or ambiguous")?;
            Ok(json!(path))
        }
        "check_extent" => {
            let width = bound_number(&a[1])?;
            let height = bound_number(&a[2])?;
            // A non-finite crop edge exceeds every finite image dimension.
            if a[0].is_null() || bound_number(&a[0][0])? > width || bound_number(&a[0][1])? > height
            {
                return Err("Atlas crop exceeds image");
            }
            Ok(Value::Null)
        }
        "source" => {
            validate_plist_sprite_source(&a[0])?;
            Ok(Value::Null)
        }
        _ => Err("Unknown image source operation"),
    }
}

pub(crate) fn validate_plist_sprite_source(source: &Value) -> Result<(), &'static str> {
    let fields = ["type", "plist", "sprite"];
    if source.as_object().is_none_or(|object| {
        object.len() != fields.len() || fields.iter().any(|field| !object.contains_key(*field))
    }) || source["type"] != "plist_sprite"
    {
        return Err("Invalid plist source");
    }
    let path = source["plist"]
        .as_str()
        .and_then(|path| AssetPath::new(path, PathUse::Runtime).ok())
        .ok_or("Invalid plist source")?;
    let sprite = source["sprite"].as_str().ok_or("Invalid plist source")?;
    ImageSource::plist(path, sprite, None).map_err(|_| "Invalid plist source")?;
    Ok(())
}

// The pinned common parser still accepts the retired texture key. Enforce the current
// three-field source contract at the Client boundary until that parser is updated.
pub(crate) fn validate_scene_plist_sources(value: &Value) -> Result<(), &'static str> {
    match value {
        Value::Object(fields) => {
            if let Some(source) = fields
                .get("source")
                .filter(|source| source["type"] == "plist_sprite")
            {
                validate_plist_sprite_source(source)?;
            }
            for child in fields.values() {
                validate_scene_plist_sources(child)?;
            }
        }
        Value::Array(entries) => {
            for child in entries {
                validate_scene_plist_sources(child)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn bound_number(value: &Value) -> Result<f64, &'static str> {
    value
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or("Invalid atlas bounds")
}

pub fn mime(extension: &str, bytes: &[u8]) -> Result<&'static str, &'static str> {
    match extension {
        "png" if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) => Ok("image/png"),
        "jpg" if bytes.starts_with(&[255, 216, 255]) => Ok("image/jpeg"),
        _ => Err("Invalid PNG/JPG signature"),
    }
}
