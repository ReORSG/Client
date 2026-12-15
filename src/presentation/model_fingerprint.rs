use super::Outcome;
use crate::serialization::valid_sha256;
use scene_logic::fingerprint::{
    Digest, FingerprintError, Incompatibility, ModelIdentity, write_structure,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub fn preimage(adapter: &str, inputs: &[(String, Vec<u8>)]) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    let borrowed: Vec<_> = inputs
        .iter()
        .map(|(label, raw)| (label.as_str(), raw.as_slice()))
        .collect();
    write_structure(adapter, &borrowed, |part| bytes.extend_from_slice(part))
        .map_err(fingerprint_error)?;
    Ok(bytes)
}

pub(crate) fn fingerprint_error(error: FingerprintError) -> &'static str {
    match error {
        FingerprintError::MissingInput => "Missing structure adapter or inputs",
        FingerprintError::InvalidLabel => "Invalid or duplicate structure input label",
        FingerprintError::TooLarge => "Structure fingerprint input is too large",
    }
}

pub(super) fn check_compatibility(saved: &Value, inspected: &Value) -> Outcome {
    let (Some(saved_identity), Some(inspected_identity)) = (identity(saved), identity(inspected))
    else {
        return Ok(json!("display_model_fingerprint_changed"));
    };
    let armatures = inspected["armatures"].as_array();
    let names: BTreeSet<_> = armatures
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|name| !name.is_empty())
        .collect();
    let name = saved["armatureName"].as_str().unwrap_or_default();
    match saved_identity.check(inspected_identity, name, &names) {
        Err(Incompatibility::StructureChanged) => Ok(json!("display_model_fingerprint_changed")),
        _ if armatures.is_none() => Err("Invalid display model armatures"),
        Err(Incompatibility::ArmatureMissing) => Ok(json!("display_model_armature_missing")),
        Ok(()) => Ok(Value::Null),
    }
}

fn identity(value: &Value) -> Option<ModelIdentity> {
    Some(ModelIdentity {
        fingerprint: digest(value["fingerprint"].as_str()?)?,
        structure_sha256: digest(value["structureSha256"].as_str()?)?,
    })
}

fn digest(value: &str) -> Option<Digest> {
    if !valid_sha256(value) {
        return None;
    }
    let mut bytes = [0; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(bytes)
}
