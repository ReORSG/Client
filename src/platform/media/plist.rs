use super::particle::ParticleAsset;
use scene_logic::{
    asset::{AssetPath, PathUse},
    atlas::{
        AtlasTexture, ExternalTextures, ParticleSourceError, ParticleTexture, ParticleTextureError,
        TextureError, atlas_page_names, particle_external_texture_path, particle_texture_source,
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

fn animation_plist_kind(plist: &Plist) -> Result<String, &'static str> {
    let Plist::Object(fields) = plist else {
        return Err("Invalid animation plist");
    };
    if fields.contains_key("frames") {
        return Ok("atlas".into());
    }
    if ["emitterType", "maxParticles", "particleLifespan"]
        .iter()
        .all(|key| fields.contains_key(*key))
    {
        return Ok("particle".into());
    }
    Err("Unknown animation plist kind")
}

#[wasm_bindgen]
pub fn binary_animation_plist_kind(bytes: &[u8]) -> Result<String, JsValue> {
    binary(bytes)
        .and_then(|plist| animation_plist_kind(&plist))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn xml_animation_plist_kind(input: &str) -> Result<String, JsValue> {
    parse_particle_xml(input)
        .and_then(|plist| animation_plist_kind(&plist))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn verify_binary_particle_texture(bytes: &[u8], file: &str) -> Result<Option<String>, JsValue> {
    binary(bytes)
        .and_then(|plist| verify_particle_texture(&plist, file))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn verify_xml_particle_texture(input: &str, file: &str) -> Result<Option<String>, JsValue> {
    parse_particle_xml(input)
        .and_then(|plist| verify_particle_texture(&plist, file))
        .map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_binary_particle_source(bytes: &[u8], file: &str) -> Result<String, JsValue> {
    inspect_particle_source(binary(bytes), file).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_xml_particle_source(input: &str, file: &str) -> Result<String, JsValue> {
    inspect_particle_source(parse_particle_xml(input), file).map_err(JsValue::from_str)
}

fn parse_particle_xml(input: &str) -> Result<Rc<Plist>, &'static str> {
    let tree = serde_json::from_str(input).map_err(|_| "Invalid plist XML tree")?;
    xml_tree(&tree)
}

#[wasm_bindgen]
pub fn prepare_binary_particle_asset(
    bytes: &[u8],
    file: &str,
    embedded: bool,
) -> Result<ParticleAsset, JsValue> {
    prepare_particle_asset(binary(bytes), file, embedded)
}

#[wasm_bindgen]
pub fn prepare_xml_particle_asset(
    input: &str,
    file: &str,
    embedded: bool,
) -> Result<ParticleAsset, JsValue> {
    prepare_particle_asset(parse_particle_xml(input), file, embedded)
}

fn prepare_particle_asset(
    plist: Result<Rc<Plist>, &'static str>,
    file: &str,
    embedded: bool,
) -> Result<ParticleAsset, JsValue> {
    let plist = plist.map_err(JsValue::from_str)?;
    let source = if embedded {
        particle_payload(&plist, file).map(ParticleTexture::Embedded)
    } else {
        particle_source(&plist, file)
    }
    .map_err(JsValue::from_str)?;
    let embedded_reference = match &source {
        ParticleTexture::Embedded(_) => embedded_particle_reference(&plist, file),
        ParticleTexture::External(_) => None,
    };
    ParticleAsset::new(&plist, source, embedded_reference)
}

fn embedded_particle_reference(plist: &Plist, file: &str) -> Option<String> {
    let Plist::Object(fields) = plist else {
        return None;
    };
    let Plist::String(name) = fields.get("textureFileName")?.as_ref() else {
        return None;
    };
    embedded_image_reference(AssetPath::new(file, PathUse::Runtime).ok()?, name)
}

fn embedded_image_reference(path: AssetPath<'_>, name: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    let reference = particle_external_texture_path(path, name, PathUse::Runtime).ok()?;
    AssetPath::new(&reference, PathUse::Runtime)
        .ok()
        .filter(|path| path.is_one_of(&["png", "jpg"]))?;
    Some(reference)
}

fn embedded_atlas_reference(plist: &Plist, file: AssetPath<'_>) -> Option<String> {
    let Plist::Object(fields) = plist else {
        return None;
    };
    let Plist::Object(metadata) = fields.get("metadata")?.as_ref() else {
        return None;
    };
    ["realTextureFileName", "textureFileName"]
        .iter()
        .find_map(|key| {
            let Plist::String(name) = metadata.get(*key)?.as_ref() else {
                return None;
            };
            embedded_image_reference(file, name)
        })
}

fn verify_particle_texture(plist: &Plist, file: &str) -> Result<Option<String>, &'static str> {
    super::embedded_texture::verify(&particle_payload(plist, file)?)?;
    Ok(embedded_particle_reference(plist, file))
}

fn inspect_particle_source(
    plist: Result<Rc<Plist>, &'static str>,
    file: &str,
) -> Result<String, &'static str> {
    let plist = plist?;
    match particle_source(&plist, file)? {
        ParticleTexture::Embedded(bytes) => {
            super::embedded_texture::verify(&bytes)?;
            Ok(json!({"external":null,"embedded_reference":embedded_particle_reference(&plist, file)}).to_string())
        }
        ParticleTexture::External(path) => {
            Ok(json!({"external":path,"embedded_reference":null}).to_string())
        }
    }
}

fn particle_source<'a>(plist: &'a Plist, file: &str) -> Result<ParticleTexture<'a>, &'static str> {
    let path = AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid particle plist path")?;
    let texture = particle_texture_source(plist, path, None, PathUse::Runtime).map_err(
        |error| match error {
            ParticleSourceError::InvalidReference => "Invalid particle textureFileName",
            ParticleSourceError::Texture(ParticleTextureError::MissingImage) => {
                "Missing or invalid particle textureFileName"
            }
            ParticleSourceError::Texture(error) => particle_texture_error(error),
        },
    )?;
    if let ParticleTexture::External(file) = &texture
        && !AssetPath::new(file, PathUse::Runtime).is_ok_and(|path| path.is_one_of(&["png", "jpg"]))
    {
        return Err("Unsupported Scene particle texture format");
    }
    Ok(texture)
}

fn particle_payload<'a>(
    plist: &'a Plist,
    file: &str,
) -> Result<std::borrow::Cow<'a, [u8]>, &'static str> {
    AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid particle plist path")?;
    scene_logic::atlas::particle_texture(plist).map_err(particle_texture_error)
}

fn particle_texture_error(error: ParticleTextureError) -> &'static str {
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
    if source.get("texture").is_some() {
        return Err("Invalid plist source");
    }
    let image = source
        .get("image")
        .map(|value| value.as_str().ok_or("Unsafe external atlas reference"))
        .transpose()?;
    let texture = plist_texture(&plist, file, None, image, None).map_err(|error| match error {
        TextureError::StorageMismatch | TextureError::EmbeddedMissing => "Invalid atlas texture",
        TextureError::InvalidEmbedded => "Invalid embedded atlas image",
        TextureError::InvalidReference => "Unsafe external atlas reference",
        TextureError::Lookup(_) => "External atlas reference is unresolved or ambiguous",
    })?;
    let Plist::Object(fields) = plist.as_ref() else {
        return Err("Plist is not a sprite atlas");
    };
    let frames = fields.get("frames").ok_or("Plist is not a sprite atlas")?;
    let (extent, frame_plan) = crate::presentation::atlas::frame_plan(frames)?;
    let mut embedded_reference = None;
    let (texture, bytes) = match texture {
        AtlasTexture::Embedded(bytes) => {
            if source["verifyEmbedded"] == true {
                super::embedded_texture::verify(&bytes)?;
            }
            embedded_reference = embedded_atlas_reference(&plist, file);
            (
                json!({"embedded":null}),
                Some(js_sys::Uint8Array::from(bytes.as_ref())),
            )
        }
        AtlasTexture::External(candidates) => (external_texture(candidates, file, frames)?, None),
    };
    Ok((
        json!({"frames":frame_plan,"texture":texture,"extent":extent,"embedded_reference":embedded_reference}),
        bytes,
    ))
}

fn external_texture(
    candidates: ExternalTextures,
    file: AssetPath<'_>,
    frames: &Plist,
) -> Result<Value, &'static str> {
    let candidates = candidates
        .with_page_names(file, atlas_page_names(frames))
        .map_err(|_| "Unsafe external atlas page reference")?;
    Ok(json!({"tiers":candidates.runtime_tiers()}))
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
