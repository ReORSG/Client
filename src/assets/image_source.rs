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
        "atlas" => atlas_texture(&a[0], &a[1]),
        "external" => external_texture(&a[0], &a[1]),
        "bounds" => {
            let width = bound_number(&a[1])?;
            let height = bound_number(&a[2])?;
            for g in a[0].as_array().ok_or("Invalid atlas bounds")? {
                if crop_end(g, "x", "sw")? > width || crop_end(g, "y", "sh")? > height {
                    return Err("Atlas crop exceeds image");
                }
            }
            Ok(Value::Null)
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

fn crop_end(frame: &Value, origin: &str, extent: &str) -> Result<f64, &'static str> {
    // Crop end coordinate = crop origin + stored extent.
    Ok(bound_number(&frame[origin])? + bound_number(&frame[extent])?)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn atlas_extent(frames: &Value) -> Result<Value, &'static str> {
    let mut right = 0.0_f64;
    let mut bottom = 0.0_f64;
    for entry in frames.as_array().ok_or("Invalid atlas bounds")? {
        right = right.max(crop_end(&entry[1], "x", "sw")?);
        bottom = bottom.max(crop_end(&entry[1], "y", "sh")?);
    }
    Ok(if right.is_finite() && bottom.is_finite() {
        json!([right, bottom])
    } else {
        Value::Null
    })
}

pub(crate) fn atlas_texture(plist: &Value, source: &Value) -> Result<Value, &'static str> {
    let embedded = [&plist["metadata"], plist].into_iter().find_map(|v| {
        ["textureImageData", "textureData", "imageData"]
            .into_iter()
            .find_map(|key| v.get(key))
    });
    if source["texture"] == "embedded" || (source.get("texture").is_none() && embedded.is_some()) {
        return Ok(json!({"embedded":embedded.ok_or("Embedded atlas image missing")?}));
    }
    if embedded.is_some() {
        return Err("Atlas storage disagrees with explicit external source");
    }
    let file = source["plist"].as_str().ok_or("Invalid plist source")?;
    let basename = file.rsplit('/').next().unwrap_or(file);
    let stem = basename
        .rsplit_once('.')
        .filter(|(_, extension)| extension.eq_ignore_ascii_case("plist"))
        .map_or(basename, |(stem, _)| stem);
    let mut names: Vec<_> = [
        source.get("image"),
        plist["metadata"].get("realTextureFileName"),
        plist["metadata"].get("textureFileName"),
    ]
    .into_iter()
    .flatten()
    .cloned()
    .collect();
    names.extend([json!(format!("{stem}.png")), json!(format!("{stem}.jpg"))]);
    Ok(json!({"names":names}))
}

pub(crate) fn external_texture(file: &Value, name: &Value) -> Result<Value, &'static str> {
    let name = name
        .as_str()
        .filter(|s| super::browser_policy::local_path(s))
        .ok_or("Unsafe external atlas reference")?;
    let extension = name.rsplit('.').next().unwrap_or(name).to_ascii_lowercase();
    if !["png", "jpg"].contains(&extension.as_str()) {
        return Err("Unsupported external atlas image format");
    }
    let file = file.as_str().ok_or("Invalid plist source")?;
    let directory = file.rfind('/').map_or("", |index| &file[..=index]);
    Ok(json!({"file":format!("{directory}{name}"),"extension":extension}))
}

pub fn mime(extension: &str, bytes: &[u8]) -> Result<&'static str, &'static str> {
    match extension {
        "png" if bytes.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]) => Ok("image/png"),
        "jpg" if bytes.starts_with(&[255, 216, 255]) => Ok("image/jpeg"),
        _ => Err("Invalid PNG/JPG signature"),
    }
}
