use super::{Outcome, animation_geometry};
use crate::serialization::value::number;
use scene_logic::{
    asset::{AssetPath, PathUse},
    export::{
        Catalog, DynamicDisplayKind, ExportDocument, ExportError, Kind, MotionIndex, Sprite,
        SpriteIndex, dynamic_frame_kind, dynamic_slot,
    },
};
use serde_json::{Value, json};
use std::collections::HashMap;
#[cfg(target_arch = "wasm32")]
use std::collections::HashSet;

fn stem(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.')
        .map_or(name, |(base, ext)| if ext.is_empty() { name } else { base })
        .to_lowercase()
}

fn references(value: &Value) -> Result<Vec<String>, &'static str> {
    if value.is_null() {
        return Ok(vec![]);
    }
    if let Some(text) = value.as_str() {
        return if text.is_empty() {
            Err("Invalid animation dependency")
        } else {
            Ok(vec![text.to_owned()])
        };
    }
    value
        .as_array()
        .ok_or("Invalid animation dependency")?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or("Invalid animation dependency")
        })
        .collect()
}

fn dependencies(kind: &Value, raw: &Value, file: &Value) -> Outcome {
    let document =
        ExportDocument::from_value(raw.clone()).map_err(|_| "Invalid animation dependency")?;
    if !matches!(
        (kind.as_str(), document.kind()),
        (Some("armature"), Kind::Armature) | (Some("widget"), Kind::Widget)
    ) {
        return Err("Invalid animation dependency");
    }
    dependency_references(&document, file.as_str().ok_or("Invalid animation file")?)
}

pub(super) fn dependency_references(document: &ExportDocument, file: &str) -> Outcome {
    let base = AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid animation file")?;
    // The host resolves the returned references against its actual dictionary.
    let catalog = Catalog::new(base, []).map_err(|_| "Invalid animation file")?;
    let dependencies = document
        .dependencies(base, &catalog)
        .map_err(|_| "Invalid animation dependency")?;
    let atlases: Vec<_> = dependencies
        .atlases
        .into_iter()
        .map(|dependency| dependency.reference)
        .collect();
    let images: Vec<_> = dependencies
        .images
        .into_iter()
        .filter(|dependency| !dependency.inferred)
        .map(|dependency| dependency.reference)
        .collect();
    Ok(json!({"atlases":atlases, "images":images}))
}

pub fn dispatch(method: &str, a: &Value) -> Outcome {
    match method {
        "hitTiming" => hit_timing(&a[0]),
        "particlePlists" => {
            let declaration = json!({"embedded_textures": a[0]});
            let paths = scene_logic::document::embedded_particle_plists(&declaration)
                .map_err(|_| "Invalid embedded texture declaration")?;
            Ok(json!(
                paths
                    .into_iter()
                    .map(|path| format!("./assets/{}", path.relative()))
                    .collect::<Vec<_>>()
            ))
        }
        "dependencies" => dependencies(&a[0], &a[1], &a[2]),
        "sprite" => sprite(a),
        "dynamicSlot" => {
            let export = atlas_path(a[0].as_str().ok_or("Invalid animation file")?)?;
            let atlas = atlas_path(a[1].as_str().ok_or("Invalid animation dependency")?)?;
            let frame = a[2].as_str().ok_or("Missing display image")?;
            let bone = a[3].as_str().ok_or("Missing animation bone")?;
            let slot = dynamic_slot(export, Sprite { atlas, frame }, bone)
                .map_err(|_| "Invalid dynamic animation bone")?;
            Ok(json!(slot.map(|slot| match slot.kind {
                DynamicDisplayKind::CharacterImage => "character_image",
                DynamicDisplayKind::ChainCount => "chain_count",
                DynamicDisplayKind::PlayerName => "player_name",
            })))
        }
        "dynamicFrame" => {
            let export = atlas_path(a[0].as_str().ok_or("Invalid animation file")?)?;
            let atlas = atlas_path(a[1].as_str().ok_or("Invalid animation dependency")?)?;
            let frame = a[2].as_str().ok_or("Missing display image")?;
            Ok(json!(dynamic_frame_kind(export, atlas, frame).is_some()))
        }
        "texture" => {
            let name = a[0].as_str().ok_or("Missing display image")?;
            let textures = a[1].as_array().ok_or("Invalid animation textures")?;
            texture(&index_textures(textures), name)
                .map(|entry| entry.cloned().unwrap_or(Value::Null))
        }
        "textureBatch" => texture_batch(&a[0], &a[1]),
        "dimensions" => {
            let t = &a[0];
            if !t.is_null()
                && ((!t["width"].is_null() && t["width"] != a[1])
                    || (!t["height"].is_null() && t["height"] != a[2]))
            {
                return Err("Animation texture dimensions disagree");
            }
            Ok(
                json!({"pX":t.get("pX").unwrap_or(&json!(0.5)),"pY":t.get("pY").unwrap_or(&json!(0.5))}),
            )
        }
        "geometry" => animation_geometry::geometry(a),
        "geometryBatch" => animation_geometry::batch(&a[0]),
        "displayModelCompatibility" => super::model_fingerprint::check_compatibility(&a[0], &a[1]),
        "armature" => select_armature(&a[0], &a[1], &a[2]),
        _ => Err("Unknown animation asset operation"),
    }
}

fn select_armature(armatures: &Value, movement: &Value, scope: &Value) -> Outcome {
    let movement = movement.as_str().ok_or("Movement not found")?;
    let scope = if scope.is_null() {
        None
    } else {
        Some(scope.as_str().ok_or("Movement not found")?)
    };
    let mut entries = Vec::new();
    for armature in armatures.as_array().ok_or("Invalid animation armatures")? {
        let name = armature["name"]
            .as_str()
            .ok_or("Invalid animation armature")?;
        let movements = armature["movements"]
            .as_array()
            .ok_or("Invalid animation movements")?;
        for key in movements {
            entries.push((name, key.as_str().ok_or("Invalid animation movement")?));
        }
    }
    let index = MotionIndex::new(entries).map_err(|_| "Invalid or duplicate animation movement")?;
    match index.resolve(scope, movement) {
        Ok((owner, _)) => Ok(json!(owner)),
        Err(ExportError::MissingMotion) => Err("Movement not found"),
        Err(_) => Err("Missing or ambiguous animation key"),
    }
}

fn texture_batch(names: &Value, textures: &Value) -> Outcome {
    let names = names.as_array().ok_or("Invalid animation display names")?;
    let textures = textures.as_array().ok_or("Invalid animation textures")?;
    let by_stem = index_textures(textures);
    // Keep errors with their display so the adapter can validate images in authored order.
    Ok(Value::Array(
        names
            .iter()
            .map(|name| {
                match name
                    .as_str()
                    .ok_or("Missing display image")
                    .and_then(|name| texture(&by_stem, name))
                {
                    Ok(value) => json!({"ok":true,"value":value}),
                    Err(error) => json!({"ok":false,"error":error}),
                }
            })
            .collect(),
    ))
}

fn index_textures(textures: &[Value]) -> HashMap<String, Option<&Value>> {
    let mut by_stem = HashMap::new();
    for texture in textures {
        if let Some(name) = texture["name"].as_str() {
            by_stem
                .entry(stem(name))
                .and_modify(|entry| *entry = None)
                .or_insert(Some(texture));
        }
    }
    by_stem
}

fn texture<'a>(
    index: &HashMap<String, Option<&'a Value>>,
    name: &str,
) -> Result<Option<&'a Value>, &'static str> {
    match index.get(&stem(name)) {
        None => Ok(None),
        Some(Some(texture)) => Ok(Some(texture)),
        Some(None) => Err("Ambiguous animation texture"),
    }
}

pub(super) fn hit_timing(movements: &Value) -> Outcome {
    let movements = movements.as_array().ok_or("Invalid effect movements")?;
    let mut result = json!({});
    for (name, field) in [
        ("blank", "start"),
        ("span", "span"),
        ("span_flip", "spanFlip"),
    ] {
        result[field] = json!(movement_seconds(movements, name)?);
    }
    Ok(result)
}

pub(super) fn movement_seconds(movements: &[Value], name: &str) -> Result<f32, &'static str> {
    let mut found = movements.iter().filter(|movement| movement["name"] == name);
    let duration = match found.next() {
        None => 0.0,
        Some(movement) => number(&movement["sourceDuration"])
            .filter(|v| *v >= 0.0 && *v <= f64::from(u32::MAX) && v.fract() == 0.0)
            .ok_or("Invalid hit-delay movement duration")?,
    };
    if found.next().is_some() {
        return Err("Ambiguous hit-delay movement");
    }
    // Hit timing uses raw frame count * f32(1/60), never the playback fallback duration.
    Ok((duration as f32) * (1.0f32 / 60.0))
}

fn sprite(a: &Value) -> Outcome {
    let name = a[0].as_str().ok_or("Missing display image")?;
    let scope = if a[1].is_null() {
        None
    } else {
        Some(a[1].as_str().ok_or("Invalid animation dependency")?)
    };
    let mut frames = Vec::new();
    for atlas in a[2].as_array().ok_or("Invalid animation atlases")? {
        if scope.is_some_and(|scope| atlas["path"] != scope) {
            continue;
        }
        let path = atlas["path"]
            .as_str()
            .ok_or("Invalid animation dependency")?;
        frames.extend(
            references(&atlas["frames"])?
                .into_iter()
                .map(|frame| (path, frame)),
        );
    }
    select_sprite(
        name,
        scope,
        frames.iter().map(|(path, frame)| (*path, frame.as_str())),
    )
}

#[derive(Default)]
#[cfg(target_arch = "wasm32")]
pub(crate) struct AnimationSpriteIndex {
    frames: HashMap<String, Vec<(String, String)>>,
    invalid_atlases: HashSet<String>,
}

#[cfg(target_arch = "wasm32")]
impl AnimationSpriteIndex {
    pub(crate) fn add_atlas(&mut self, path: &str, frames: Vec<String>) {
        if atlas_path(path).is_err() || frames.iter().any(String::is_empty) {
            self.invalid_atlases.insert(path.to_owned());
            return;
        }
        for frame in frames {
            self.frames
                .entry(stem(&frame))
                .or_default()
                .push((path.to_owned(), frame));
        }
    }

    pub(crate) fn select(&self, name: &str, scope: Option<&str>) -> Outcome {
        if name.is_empty() {
            return Err("Missing display image");
        }
        if scope.map_or(!self.invalid_atlases.is_empty(), |path| {
            self.invalid_atlases.contains(path)
        }) {
            return Err("Invalid animation dependency");
        }
        // Keep an owned stem index between WASM calls. SceneLogic resolves
        // candidates from the matching bucket without rebuilding the full index.
        let candidates = self
            .frames
            .get(&stem(name))
            .into_iter()
            .flatten()
            .map(|(path, frame)| (path.as_str(), frame.as_str()));
        select_sprite(name, scope, candidates)
    }
}

fn select_sprite<'a>(
    name: &str,
    scope: Option<&str>,
    candidates: impl Iterator<Item = (&'a str, &'a str)>,
) -> Outcome {
    let scope = scope.map(atlas_path).transpose()?;
    let sprites = candidates
        .map(|(file, frame)| {
            Ok(Sprite {
                atlas: atlas_path(file)?,
                frame,
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    match SpriteIndex::new(sprites).resolve(name, scope) {
        Ok(Some(sprite)) => {
            return Ok(
                json!({"atlas":{"path":format!("./assets/{}", sprite.atlas.relative()),"frame":sprite.frame}}),
            );
        }
        Ok(None) => (),
        Err(ExportError::AmbiguousSprite) => return Err("Ambiguous animation sprite"),
        Err(ExportError::MissingSprite) if scope.is_some() => {
            return Err("Display missing from specified atlas");
        }
        Err(_) => return Err("Missing display image"),
    }
    let candidates = if name.ends_with(".png") || name.ends_with(".jpg") {
        vec![name.to_owned()]
    } else {
        vec![format!("{name}.png"), format!("{name}.jpg")]
    };
    Ok(json!({"candidates":candidates}))
}

fn atlas_path(file: &str) -> Result<AssetPath<'_>, &'static str> {
    AssetPath::new(file, PathUse::Runtime).map_err(|_| "Invalid animation dependency")
}
