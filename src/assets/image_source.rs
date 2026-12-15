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
            if a[0]["type"] != "plist_sprite"
                || !a[0]["sprite"].is_string()
                || a[0].get("texture").is_some_and(|texture| {
                    ![json!("embedded"), json!("external")].contains(texture)
                })
            {
                return Err("Invalid plist source");
            }
            Ok(Value::Null)
        }
        _ => Err("Unknown image source operation"),
    }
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
