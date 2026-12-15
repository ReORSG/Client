use scene_logic::{
    asset::{AssetPath, PathUse, TextureStorage},
    atlas::{
        AtlasTexture, ExternalTextures, FrameError, Rotation, TextureError, plist_frame_geometry,
        plist_texture,
    },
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

#[wasm_bindgen]
pub fn verify_binary_particle_texture(bytes: &[u8], file: &str) -> Result<(), JsValue> {
    binary(bytes)
        .and_then(|plist| verify_particle_texture(&plist, file))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn verify_xml_particle_texture(input: &str, file: &str) -> Result<(), JsValue> {
    let tree =
        serde_json::from_str(input).map_err(|_| JsValue::from_str("Invalid plist XML tree"))?;
    xml_tree(&tree)
        .and_then(|plist| verify_particle_texture(&plist, file))
        .map_err(JsValue::from_str)
}

fn verify_particle_texture(plist: &Plist, file: &str) -> Result<(), &'static str> {
    use scene_logic::atlas::{ParticleTextureError, particle_texture};
    AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid particle plist path")?;
    particle_texture(plist)
        .map(|_| ())
        .map_err(|error| match error {
            ParticleTextureError::InvalidParticle => "Invalid particle plist",
            ParticleTextureError::MissingImage => "Missing textureImageData in particle plist",
            ParticleTextureError::InvalidImage => "Invalid textureImageData in particle plist",
        })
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

fn read_atlas(
    plist: Result<Rc<Plist>, &'static str>,
    source: &str,
    input_size: usize,
    integer: fn(i64) -> Value,
) -> Result<(Value, Option<js_sys::Uint8Array>), &'static str> {
    let plist = plist?;
    let source: Value =
        serde_json::from_str(source).map_err(|_| "Invalid image source arguments")?;
    let file = source["plist"]
        .as_str()
        .and_then(|path| AssetPath::new(path, PathUse::Runtime).ok())
        .ok_or("Invalid plist source")?;
    let storage = match source.get("texture") {
        None => None,
        Some(value) if value == "embedded" => Some(TextureStorage::Embedded),
        Some(value) if value == "external" => Some(TextureStorage::External),
        Some(_) => return Err("Invalid plist source"),
    };
    let image = source
        .get("image")
        .map(|value| value.as_str().ok_or("Unsafe external atlas reference"))
        .transpose()?;
    let texture =
        plist_texture(&plist, file, storage, image, None).map_err(|error| match error {
            TextureError::StorageMismatch => {
                "Atlas storage disagrees with explicit external source"
            }
            TextureError::EmbeddedMissing => "Embedded atlas image missing",
            TextureError::InvalidEmbedded => "Invalid embedded atlas image",
            TextureError::InvalidReference => "Unsafe external atlas reference",
            TextureError::Lookup(_) => "External atlas reference is unresolved or ambiguous",
        })?;
    let Plist::Object(fields) = plist.as_ref() else {
        return Err("Plist is not a sprite atlas");
    };
    let frames = fields.get("frames").ok_or("Plist is not a sprite atlas")?;
    let geometry = plist_frame_geometry(&plist).map_err(|error| match error {
        FrameError::MissingFrames => "Empty atlas",
        FrameError::DuplicateFrame(_) => "Duplicate or unnamed atlas frame",
        FrameError::InvalidFrame(_) => "Invalid atlas frame bounds",
        FrameError::Limit => "Atlas frame limit exceeded",
    })?;
    let (texture, bytes) = match texture {
        AtlasTexture::Embedded(bytes) => (
            json!({"embedded":null}),
            Some(js_sys::Uint8Array::from(bytes.as_ref())),
        ),
        AtlasTexture::External(candidates) => {
            let mut remaining =
                input_size.saturating_add(crate::serialization::json::MAX_JSON_BYTES);
            let pages = crate::assets::plist::json_value(frames, &mut remaining, 0, integer)?;
            (external_texture(candidates, file, &pages)?, None)
        }
    };
    let mut extent = [0; 2];
    let frames: Vec<_> = geometry
        .into_iter()
        .map(|(name, frame)| {
            let [x, y] = frame.packed_origin();
            let [sw, sh] = frame.packed_size();
            let [width, height] = frame.original().extent();
            let [ox, oy] = frame.trim_origin();
            let rotated = frame.rotation() == Rotation::Clockwise;
            let [tw, th] = if rotated { [sh, sw] } else { [sw, sh] };
            let [right, bottom] = frame.packed_extent();
            extent[0] = extent[0].max(right);
            extent[1] = extent[1].max(bottom);
            (
                name,
                json!({"x":x,"y":y,"sw":sw,"sh":sh,"tw":tw,"th":th,
            "width":width,"height":height,"ox":ox,"oy":oy,"rotated":rotated}),
            )
        })
        .collect();
    Ok((
        json!({"frames":frames,"texture":texture,"extent":extent}),
        bytes,
    ))
}

fn external_texture(
    candidates: ExternalTextures,
    file: AssetPath<'_>,
    frames: &Value,
) -> Result<Value, &'static str> {
    let mut tiers = candidates.tiers().to_vec();
    let empty = Plist::Object(Default::default());
    let pages = crate::presentation::atlas::page_group_names(frames)
        .map(|page| {
            let AtlasTexture::External(page_candidates) = plist_texture(
                &empty,
                file,
                Some(TextureStorage::External),
                Some(page),
                None,
            )
            .map_err(|_| "Unsafe external atlas page reference")?
            else {
                return Err("Invalid external atlas page reference");
            };
            page_candidates
                .tiers()
                .first()
                .and_then(|tier| tier.first())
                .cloned()
                .ok_or("Invalid external atlas page reference")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if !pages.is_empty() {
        tiers.push(pages);
    }
    Ok(json!({"tiers":tiers}))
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
