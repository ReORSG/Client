use scene_logic::{
    asset::{AssetPath, PathUse, TextureStorage},
    atlas::{AtlasTexture, TextureError, plist_texture},
    plist::{Value as Plist, binary, xml_tree},
};
use serde_json::{Value, json};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn parse_binary_plist(bytes: &[u8]) -> String {
    crate::serialization::value::response(crate::assets::plist::binary(bytes))
}
#[wasm_bindgen]
pub fn parse_xml_plist_tree(input: &str) -> String {
    crate::serialization::value::response(xml_plist(input))
}

#[wasm_bindgen]
pub fn plan_binary_plist_atlas(bytes: &[u8], source: &str) -> String {
    crate::serialization::value::response(atlas_plan(crate::assets::plist::binary(bytes), source))
}

#[wasm_bindgen]
pub fn plan_xml_plist_atlas(input: &str, source: &str) -> String {
    crate::serialization::value::response(atlas_plan(xml_plist(input), source))
}

#[wasm_bindgen]
pub fn read_binary_plist_atlas(bytes: &[u8], source: &str) -> js_sys::Array {
    atlas_buffers(read_atlas(binary(bytes), source, bytes.len(), |n| json!(n)))
}

#[wasm_bindgen]
pub fn read_xml_plist_atlas(input: &str, source: &str) -> js_sys::Array {
    let plist = serde_json::from_str(input)
        .map_err(|_| "Invalid plist XML tree")
        .and_then(|value| xml_tree(&value));
    atlas_buffers(read_atlas(plist, source, input.len(), |n| json!(n as f64)))
}

fn xml_plist(input: &str) -> crate::serialization::value::Outcome {
    serde_json::from_str(input)
        .map_err(|_| "Invalid plist XML tree")
        .and_then(|value| crate::assets::plist::xml_tree(&value))
}

fn atlas_plan(
    plist: crate::serialization::value::Outcome,
    source: &str,
) -> crate::serialization::value::Outcome {
    plist.and_then(|plist| {
        let source = serde_json::from_str(source).map_err(|_| "Invalid image source arguments")?;
        crate::presentation::atlas::source_plan(&plist, &source)
    })
}

fn field<'a>(plist: &'a Plist, key: &str) -> Option<&'a Plist> {
    match plist {
        Plist::Object(fields) => fields.get(key).map(AsRef::as_ref),
        _ => None,
    }
}

fn read_atlas(
    plist: Result<Rc<Plist>, &'static str>,
    source: &str,
    input_size: usize,
    integer: fn(i64) -> Value,
) -> Result<(Value, Option<js_sys::Uint8Array>), &'static str> {
    let plist = plist?;
    let source: Value =
        serde_json::from_str(source).map_err(|_| "Invalid image source arguments")?;
    let embedded = field(&plist, "metadata")
        .into_iter()
        .chain([plist.as_ref()])
        .any(|object| {
            ["textureImageData", "textureData", "imageData"]
                .iter()
                .any(|key| field(object, key).is_some())
        });
    let mut remaining = input_size.saturating_add(crate::serialization::json::MAX_JSON_BYTES);
    let (mut plan, bytes) = if embedded || source["texture"] == "embedded" {
        let file = source["plist"]
            .as_str()
            .and_then(|path| AssetPath::new(path, PathUse::Runtime).ok())
            .ok_or("Invalid plist source")?;
        let storage = match source.get("texture") {
            None => None,
            Some(value) if value == "embedded" => Some(TextureStorage::Embedded),
            Some(_) => Some(TextureStorage::External),
        };
        let texture =
            plist_texture(&plist, file, storage, None, None).map_err(|error| match error {
                TextureError::StorageMismatch => {
                    "Atlas storage disagrees with explicit external source"
                }
                TextureError::EmbeddedMissing => "Embedded atlas image missing",
                _ => "Invalid embedded atlas image",
            })?;
        let AtlasTexture::Embedded(bytes) = texture else {
            return Err("Embedded atlas image missing");
        };
        let frames = field(&plist, "frames").ok_or("Plist is not a sprite atlas")?;
        let frames = crate::assets::plist::json_value(frames, &mut remaining, 0, integer)?;
        let frames = crate::presentation::atlas::frames(&frames)?;
        (
            json!({"frames":frames,"texture":{"embedded":null}}),
            Some(js_sys::Uint8Array::from(bytes.as_ref())),
        )
    } else {
        let document = crate::assets::plist::json_value(&plist, &mut remaining, 0, integer)?;
        (
            crate::presentation::atlas::source_plan(&document, &source)?,
            None,
        )
    };
    plan["extent"] = crate::assets::image_source::atlas_extent(&plan["frames"])?;
    Ok((plan, bytes))
}

fn atlas_buffers(plan: Result<(Value, Option<js_sys::Uint8Array>), &'static str>) -> js_sys::Array {
    let (metadata, bytes) = match plan {
        Ok((metadata, bytes)) => (Ok(metadata), bytes),
        Err(error) => (Err(error), None),
    };
    let result = js_sys::Array::new();
    result.push(&JsValue::from_str(&crate::serialization::value::response(
        metadata,
    )));
    if let Some(bytes) = bytes {
        result.push(bytes.as_ref());
    }
    result
}
#[wasm_bindgen]
pub fn decode_plist_base64(text: &str) -> Result<Vec<u8>, JsValue> {
    crate::assets::plist::base64(text).map_err(JsValue::from_str)
}
