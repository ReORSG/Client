use super::particle::ParticleEmitter;
use scene_logic::{
    asset::{AssetPath, PathUse, TextureStorage},
    atlas::{AtlasTexture, ExternalTextures, TextureError, plist_texture},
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
pub fn read_binary_plist_atlas(bytes: &[u8], source: &str) -> js_sys::Array {
    atlas_buffers(read_atlas(binary(bytes), source))
}

#[wasm_bindgen]
pub fn read_xml_plist_atlas(input: &str, source: &str) -> js_sys::Array {
    let plist = serde_json::from_str(input)
        .map_err(|_| "Invalid plist XML tree")
        .and_then(|value| xml_tree(&value));
    atlas_buffers(read_atlas(plist, source))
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
pub fn read_binary_particle_texture(
    bytes: &[u8],
    file: &str,
) -> Result<js_sys::Uint8Array, JsValue> {
    read_particle_texture(binary(bytes), file)
}

#[wasm_bindgen]
pub fn read_xml_particle_texture(input: &str, file: &str) -> Result<js_sys::Uint8Array, JsValue> {
    read_particle_texture(parse_particle_xml(input), file)
}

#[wasm_bindgen]
pub fn verify_xml_particle_texture(input: &str, file: &str) -> Result<(), JsValue> {
    parse_particle_xml(input)
        .and_then(|plist| verify_particle_texture(&plist, file))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_binary_particle_source(bytes: &[u8], file: &str) -> Result<Option<String>, JsValue> {
    inspect_particle_source(binary(bytes), file).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_xml_particle_source(input: &str, file: &str) -> Result<Option<String>, JsValue> {
    inspect_particle_source(parse_particle_xml(input), file).map_err(JsValue::from_str)
}

fn parse_particle_xml(input: &str) -> Result<Rc<Plist>, &'static str> {
    let tree = serde_json::from_str(input).map_err(|_| "Invalid plist XML tree")?;
    xml_tree(&tree)
}

#[wasm_bindgen]
pub fn read_binary_particle_emitter(bytes: &[u8]) -> Result<Option<ParticleEmitter>, JsValue> {
    let plist = binary(bytes).map_err(JsValue::from_str)?;
    ParticleEmitter::read(&plist)
}

#[wasm_bindgen]
pub fn read_xml_particle_emitter(input: &str) -> Result<Option<ParticleEmitter>, JsValue> {
    let plist = parse_particle_xml(input).map_err(JsValue::from_str)?;
    ParticleEmitter::read(&plist)
}

fn read_particle_texture(
    plist: Result<Rc<Plist>, &'static str>,
    file: &str,
) -> Result<js_sys::Uint8Array, JsValue> {
    let plist = plist.map_err(JsValue::from_str)?;
    let bytes = particle_payload(&plist, file).map_err(JsValue::from_str)?;
    Ok(js_sys::Uint8Array::from(bytes.as_ref()))
}

fn verify_particle_texture(plist: &Plist, file: &str) -> Result<(), &'static str> {
    super::embedded_texture::verify(&particle_payload(plist, file)?)
}

fn inspect_particle_source(
    plist: Result<Rc<Plist>, &'static str>,
    file: &str,
) -> Result<Option<String>, &'static str> {
    use scene_logic::atlas::{ParticleTextureError, particle_texture};
    let plist = plist?;
    AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid particle plist path")?;
    match particle_texture(&plist) {
        Ok(bytes) => {
            super::embedded_texture::verify(&bytes)?;
            return Ok(None);
        }
        Err(ParticleTextureError::MissingImage) => {}
        Err(error) => return Err(particle_texture_error(error)),
    }
    let Plist::Object(fields) = plist.as_ref() else {
        return Err("Invalid particle plist");
    };
    let Some(Plist::String(name)) = fields.get("textureFileName").map(AsRef::as_ref) else {
        return Err("Missing or invalid particle textureFileName");
    };
    let (directory, _) = file.rsplit_once('/').ok_or("Invalid particle plist path")?;
    let image = format!("{directory}/{name}");
    AssetPath::new(&image, PathUse::Runtime).map_err(|_| "Invalid particle textureFileName")?;
    Ok(Some(image))
}

fn particle_payload<'a>(
    plist: &'a Plist,
    file: &str,
) -> Result<std::borrow::Cow<'a, [u8]>, &'static str> {
    AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid particle plist path")?;
    scene_logic::atlas::particle_texture(plist).map_err(particle_texture_error)
}

fn particle_texture_error(error: scene_logic::atlas::ParticleTextureError) -> &'static str {
    use scene_logic::atlas::ParticleTextureError;
    match error {
        ParticleTextureError::InvalidParticle => "Invalid particle plist",
        ParticleTextureError::MissingImage => "Missing textureImageData in particle plist",
        ParticleTextureError::InvalidImage => "Invalid textureImageData in particle plist",
    }
}

fn read_atlas(
    plist: Result<Rc<Plist>, &'static str>,
    source: &str,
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
    let (extent, frame_plan) = crate::presentation::atlas::frame_plan(frames)?;
    let (texture, bytes) = match texture {
        AtlasTexture::Embedded(bytes) => (
            json!({"embedded":null}),
            Some(js_sys::Uint8Array::from(bytes.as_ref())),
        ),
        AtlasTexture::External(candidates) => (external_texture(candidates, file, frames)?, None),
    };
    Ok((
        json!({"frames":frame_plan,"texture":texture,"extent":extent}),
        bytes,
    ))
}

fn external_texture(
    candidates: ExternalTextures,
    file: AssetPath<'_>,
    frames: &Plist,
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
