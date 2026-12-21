use super::particle::ParticleAsset;
use scene_logic::{
    asset::{AssetPath, PathUse},
    atlas::{
        AtlasTexture, ExternalTextures, ParticleSourceError, ParticleTexture, ParticleTextureError,
        TextureError, atlas_page_names, particle_external_texture_path, particle_texture_source,
        plist_texture,
    },
    plist::{Kind, Value as Plist, kind, parse},
};
use serde_json::{Value, json};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn parse_plist(bytes: &[u8]) -> Result<String, JsValue> {
    crate::assets::plist::parse(bytes)
        .map(|value| value.to_string())
        .map_err(|error| JsValue::from_str(&error))
}

#[wasm_bindgen]
pub fn read_plist_atlas(bytes: &[u8], source: &str) -> js_sys::Array {
    atlas_buffers(
        parse(bytes).and_then(|plist| read_atlas(Ok(plist), source).map_err(str::to_owned)),
    )
}
fn animation_plist_kind(plist: &Plist) -> Result<String, &'static str> {
    match kind(plist) {
        Kind::Atlas => Ok("atlas".into()),
        Kind::Particle => Ok("particle".into()),
        Kind::Unsupported => Err("Unknown animation plist kind"),
    }
}
#[wasm_bindgen]
pub fn read_animation_plist_kind(bytes: &[u8]) -> Result<String, JsValue> {
    let plist = parse(bytes).map_err(|error| JsValue::from_str(&error))?;
    animation_plist_kind(&plist).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn verify_plist_particle_texture(bytes: &[u8], file: &str) -> Result<Option<String>, JsValue> {
    let plist = parse(bytes).map_err(|error| JsValue::from_str(&error))?;
    verify_particle_texture(&plist, file).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_plist_particle_source(bytes: &[u8], file: &str) -> Result<String, JsValue> {
    let plist = parse(bytes).map_err(|error| JsValue::from_str(&error))?;
    inspect_particle_source(Ok(plist), file).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn prepare_plist_particle_asset(
    bytes: &[u8],
    file: &str,
    embedded: bool,
) -> Result<ParticleAsset, JsValue> {
    let plist = parse(bytes).map_err(|error| JsValue::from_str(&error))?;
    prepare_particle_asset(Ok(plist), file, embedded)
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
    let (extent, frame_plan) = if let Some(export) = source.get("animation") {
        let export = export
            .as_str()
            .and_then(|path| AssetPath::new(path, PathUse::Runtime).ok())
            .ok_or("Invalid animation file")?;
        crate::presentation::atlas::animation_frame_plan(&plist, export, file)?
    } else {
        crate::presentation::atlas::frame_plan(frames)?
    };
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

fn atlas_buffers(plan: Result<(Value, Option<js_sys::Uint8Array>), String>) -> js_sys::Array {
    let (metadata, bytes) = match plan {
        Ok((metadata, bytes)) => (Ok(metadata), bytes),
        Err(error) => (Err(error), None),
    };
    let result = js_sys::Array::new();
    let response = match metadata {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(error) => json!({"ok":false,"error":error}),
    };
    result.push(&JsValue::from_str(&response.to_string()));
    if let Some(bytes) = bytes {
        result.push(bytes.as_ref());
    }
    result
}
#[wasm_bindgen]
pub fn decode_plist_base64(text: &str) -> Result<Vec<u8>, JsValue> {
    crate::assets::plist::base64(text).map_err(JsValue::from_str)
}
