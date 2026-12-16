use super::Outcome;
use crate::serialization::value::number;
use scene_logic::export::{ArmatureError, ExportDocument, ExportDocumentError, ExportError, Kind};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub fn object(v: &Value) -> Result<(), &'static str> {
    if v.is_object() {
        Ok(())
    } else {
        Err("Invalid animation object")
    }
}
pub fn list(v: &Value) -> Result<&[Value], &'static str> {
    if v.is_null() {
        return Ok(&[]);
    }
    v.as_array().map(Vec::as_slice).ok_or("Invalid collection")
}
pub fn num(v: Option<&Value>, fallback: f64) -> Result<f64, &'static str> {
    v.map(|v| number(v).ok_or("Invalid animation number"))
        .unwrap_or(Ok(fallback))
}
fn name(v: &Value) -> Result<&str, &'static str> {
    v.as_str()
        .filter(|s| !s.is_empty())
        .ok_or("Missing animation name")
}
fn boolean(v: Option<&Value>, fallback: bool) -> Result<bool, &'static str> {
    match v {
        None => Ok(fallback),
        Some(Value::Bool(v)) => Ok(*v),
        Some(v) if v == 0 => Ok(false),
        Some(v) if v == 1 => Ok(true),
        _ => Err("Invalid animation boolean"),
    }
}
pub fn components(v: &Value) -> Outcome {
    object(v)?;
    let mut out = json!({});
    for k in ["x", "y", "cX", "cY", "kX", "kY"] {
        out[k] = json!(num(
            v.get(k),
            if k == "cX" || k == "cY" { 1.0 } else { 0.0 }
        )?);
    }
    Ok(out)
}
fn frame(v: &Value) -> Outcome {
    let mut f = components(v)?;
    let fi = num(v.get("fi"), 0.0)?;
    if fi < 0.0 {
        return Err("Negative animation keyframe");
    }
    f["fi"] = json!(fi);
    f["z"] = json!(num(v.get("z"), 0.0)?);
    f["tweenFrame"] = json!(boolean(v.get("tweenFrame"), true)?);
    f["twE"] = json!(num(v.get("twE"), 0.0)?);
    let mut color = Vec::new();
    if let Some(c) = v.get("color") {
        object(c)?;
    }
    for k in ["r", "g", "b", "a"] {
        let n = num(v.get("color").and_then(|c| c.get(k)), 255.0)?;
        if !(0.0..=255.0).contains(&n) {
            return Err("Invalid animation color");
        }
        color.push(n);
    }
    f["color"] = json!(color);
    for (k, max) in [
        ("dI", None),
        ("bd_src", Some(776.0)),
        ("bd_dst", Some(775.0)),
    ] {
        if let Some(value) = v.get(k) {
            let n = num(Some(value), 0.0)?;
            if n.fract() != 0.0 {
                return Err("Invalid animation index or blend factor");
            }
            if let Some(max) = max
                && n != 0.0
                && n != 1.0
                && !(768.0..=max).contains(&n)
            {
                return Err("Unsupported blend factor");
            }
            f[k] = json!(n);
        }
    }
    Ok(f)
}
fn bone(v: &Value) -> Outcome {
    let mut b = components(v)?;
    let mut displays = Vec::new();
    for d in list(&v["display_data"])? {
        object(d)?;
        let skins = list(&d["skin_data"])?
            .iter()
            .map(components)
            .collect::<Result<Vec<_>, _>>()?;
        let kind = num(d.get("displayType"), 0.0)?;
        if kind < 0.0 || kind.fract() != 0.0 {
            return Err("Invalid display type");
        }
        let mut display =
            json!({"type":kind,"skin":skins.first().cloned().unwrap_or(components(&json!({}))?)});
        for k in ["name", "plist"] {
            if let Some(v) = d.get(k) {
                display[k] = v.clone();
            }
        }
        displays.push(display);
    }
    let index = num(v.get("dI"), 0.0)?;
    if index.fract() != 0.0 {
        return Err("Invalid display index");
    }
    b["name"] = json!(name(&v["name"])?);
    b["parent"] = v
        .get("parent")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(json!(""));
    b["z"] = json!(num(v.get("z"), 0.0)?);
    b["dI"] = json!(index);
    b["displays"] = json!(displays);
    Ok(b)
}
fn movement(v: &Value, bones: &[Value]) -> Outcome {
    object(v)?;
    let mut timelines = Vec::new();
    let mut names = BTreeSet::new();
    let mut latest = 0.0f64;
    for t in list(&v["mov_bone_data"])? {
        object(t)?;
        let id = name(&t["name"])?;
        if !bones.iter().any(|b| b["name"] == id) {
            return Err("Unknown timeline bone");
        }
        if !names.insert(id) {
            return Err("Duplicate animation reference");
        }
        let mut frames = list(&t["frame_data"])?
            .iter()
            .map(frame)
            .collect::<Result<Vec<_>, _>>()?;
        frames.sort_by(|a, b| {
            a["fi"]
                .as_f64()
                .unwrap_or_default()
                .total_cmp(&b["fi"].as_f64().unwrap_or_default())
        });
        if frames.windows(2).any(|w| w[0]["fi"] == w[1]["fi"]) {
            return Err("Duplicate animation reference");
        }
        for f in &frames {
            latest = latest.max(f["fi"].as_f64().unwrap_or_default());
        }
        timelines.push(json!([id,{"name":id,"frames":frames}]));
    }
    let source_duration = num(v.get("dr"), 0.0)?;
    let mut duration = source_duration;
    // Missing duration counts display frames: max(1, floor(latest keyframe) + 1).
    if duration <= 0.0 {
        duration = (latest.floor() + 1.0).max(1.0);
    }
    if duration.fract() != 0.0 || duration > 9_007_199_254_740_991.0 {
        return Err("Invalid movement duration");
    }
    Ok(
        json!({"name":name(&v["name"])?,"duration":duration,"sourceDuration":source_duration,"loop":boolean(v.get("lp"),false)?,"timelines":timelines}),
    )
}
fn bone_order(document: &ExportDocument, name: &str) -> Result<Vec<usize>, &'static str> {
    let skeleton = document.skeleton(name).map_err(|error| match error {
        ArmatureError::ParentCycle(_) => "Cyclic bone parent",
        ArmatureError::UnknownParent(_) => "Unknown bone parent",
        ArmatureError::InvalidField("parent") => "Invalid bone parent",
        ArmatureError::DuplicateBone(_) => "Duplicate animation reference",
        _ => "Invalid armature skeleton",
    })?;
    Ok(skeleton
        .bones
        .into_iter()
        .map(|bone| bone.source_index)
        .collect())
}

fn unique(values: &[Value]) -> Result<(), &'static str> {
    let mut names = BTreeSet::new();
    for v in values {
        if !names.insert(name(&v["name"])?) {
            return Err("Duplicate animation reference");
        }
    }
    Ok(())
}
pub fn parse(bytes: &[u8]) -> Outcome {
    parse_with_dependencies(bytes, None)
}

pub fn parse_with_dependencies(bytes: &[u8], file: Option<&str>) -> Outcome {
    let document = ExportDocument::parse(bytes, bytes.len()).map_err(|error| match error {
        ExportDocumentError::Encoding => "Invalid ExportJson encoding",
        ExportDocumentError::Structure(ExportError::AmbiguousKind) => {
            "Ambiguous ExportJson structure"
        }
        ExportDocumentError::Structure(_) => "Unsupported ExportJson structure",
        _ => "Invalid ExportJson",
    })?;
    let mut model = parse_document(&document)?;
    if let Some(file) = file {
        // The loader reports dependency failures after its dictionary and particle checks.
        model["dependencies"] =
            match super::animation_assets::dependency_references(&document, file) {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(error) => json!({"ok":false,"error":error}),
            };
    }
    Ok(model)
}

fn parse_document(document: &ExportDocument) -> Outcome {
    let root = document.raw();
    if document.kind() == Kind::Widget {
        if !root["widgetTree"].is_object() {
            return Err("Unsupported ExportJson structure");
        }
        return Ok(json!({"kind":"widget","raw":root}));
    }
    document.armature_motions().map_err(|error| match error {
        ExportDocumentError::UnknownArmature(_) => "Unknown animation armature",
        ExportDocumentError::Field("name") => "Missing animation name",
        ExportDocumentError::Field(_) => "Invalid collection",
        _ => "Duplicate animation reference",
    })?;
    let raw_armatures = list(&root["armature_data"])?;
    num(root.get("content_scale"), 0.0)?;
    let mut armatures = Vec::new();
    let mut particle_references = Vec::new();
    for a in raw_armatures {
        object(a)?;
        let bones = list(&a["bone_data"])?
            .iter()
            .map(bone)
            .collect::<Result<Vec<_>, _>>()?;
        for bone in &bones {
            if let Some(displays) = bone["displays"].as_array() {
                particle_references.extend(
                    displays
                        .iter()
                        .filter(|d| d["type"].as_f64() == Some(2.0))
                        .map(|d| {
                            d.get("plist")
                                .filter(|plist| !plist.is_null())
                                .unwrap_or(&d["name"])
                                .clone()
                        }),
                );
            }
        }
        armatures.push(json!({"name":name(&a["name"])?,"bones":bones,"movements":[]}));
    }
    // Resolve parent relationships independently of the browser's display
    // metadata. The shared skeleton uses bounded render indices, whereas the
    // Client wire model keeps authored display values for diagnostics.
    let hierarchy = armatures
        .iter()
        .map(|armature| {
            let bones: Vec<_> = armature["bones"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|bone| json!({"name":bone["name"],"parent":bone["parent"]}))
                .collect();
            json!({"name":armature["name"],"bone_data":bones})
        })
        .collect::<Vec<_>>();
    let hierarchy = serde_json::to_vec(&json!({"armature_data":hierarchy}))
        .map_err(|_| "Invalid armature skeleton")?;
    let hierarchy = ExportDocument::parse(&hierarchy, hierarchy.len())
        .map_err(|_| "Invalid armature skeleton")?;
    for armature in &mut armatures {
        armature["order"] = json!(bone_order(&hierarchy, name(&armature["name"])?)?);
    }
    let animations = list(&root["animation_data"])?;
    for a in animations {
        let armature = armatures
            .iter_mut()
            .find(|arm| arm["name"] == a["name"])
            .ok_or("Unknown animation armature")?;
        let bones = armature["bones"]
            .as_array()
            .ok_or("Invalid armature bones")?;
        let movements = list(&a["mov_data"])?
            .iter()
            .map(|m| movement(m, bones))
            .collect::<Result<Vec<_>, _>>()?;
        armature["movements"] = json!(movements);
    }
    let mut textures = Vec::new();
    for t in list(&root["texture_data"])? {
        object(t)?;
        let mut texture =
            json!({"name":name(&t["name"])?,"pX":num(t.get("pX"),0.5)?,"pY":num(t.get("pY"),0.5)?});
        for k in ["width", "height"] {
            texture[k] = match t.get(k) {
                Some(v) => json!(num(Some(v), 0.0)?),
                None => Value::Null,
            };
        }
        if let Some(plist) = t.get("plistFile") {
            texture["plist"] = plist.clone();
        }
        textures.push(texture);
    }
    unique(&textures)?;
    Ok(
        json!({"kind":"armature","armatures":armatures,"textures":textures,"raw":root,
        "particleReferences":particle_references}),
    )
}
