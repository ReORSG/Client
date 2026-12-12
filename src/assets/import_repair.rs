use crate::serialization::value::{MAX_SAFE_INTEGER, positive_safe_u64 as id};
use serde_json::{Value, json};
use std::collections::{BTreeMap, btree_map::Entry};

use super::browser_policy::hash;

pub fn recovery_inventory(plans: &Value) -> Result<Value, &'static str> {
    let plans = plans.as_array().ok_or("Invalid asset repair records")?;
    let mut first_by_item = BTreeMap::new();
    let mut pending = None;
    let mut conflict = false;
    for (index, plan) in plans.iter().enumerate() {
        let scope = id(&plan["scope_import_id"]).ok_or("Invalid repair import ID")?;
        match first_by_item.entry(scope) {
            Entry::Vacant(slot) => {
                slot.insert(index);
            }
            Entry::Occupied(_) => conflict = true,
        }
        if plan["phase"] != "committed" && pending.replace(index).is_some() {
            conflict = true;
        }
    }
    let first = first_by_item.into_values().collect::<Vec<_>>();
    Ok(json!({"first": first, "pending": pending, "conflict": conflict}))
}

pub fn committed_plan(request: &Value, entries: &Value) -> Result<Value, &'static str> {
    let entries = entries.as_array().ok_or("Missing original repair paths")?;
    let affected = request["affected"]
        .as_object()
        .ok_or("Missing affected repair paths")?;
    let scope = &request["scope_import_id"];
    let planned: Vec<_> = entries
        .iter()
        .map(|entry| {
            let path = &entry["destination_path"];
            let sha256 = &entry["new_sha256"];
            let damaged = path.as_str().and_then(|path| affected.get(path));
            json!({
                "path": path,
                "expected_before_sha256": damaged.unwrap_or(sha256),
                "expected_after_sha256": sha256,
                "source_path": damaged.map_or(&Value::Null, |_| &request["source_path"]),
                "import_id": scope,
            })
        })
        .collect();
    Ok(json!({
        "schema_version": 1,
        "repair_id": request["repair_id"],
        "operation_id": request["operation_id"],
        "phase": "prepared",
        "action": "repair",
        "scope_import_id": scope,
        "base_phase": "committed",
        "confirmed_at": request["confirmed_at"],
        "entries": planned,
    }))
}

pub fn validate(plan: &Value, origin: &Value) -> Result<Value, &'static str> {
    let operation_id = id(&plan["operation_id"]).ok_or("Invalid repair operation ID")?;
    let repair_id = id(&plan["repair_id"])
        .filter(|id| *id != operation_id)
        .ok_or("Invalid repair ID")?;
    let action = plan["action"].as_str().ok_or("Invalid repair action")?;
    if plan.as_object().is_none_or(|p| p.len() != 9)
        || plan["schema_version"].as_u64() != Some(1)
        || !matches!(
            plan["phase"].as_str(),
            Some("planned" | "prepared" | "committed")
        )
        || !matches!(action, "repair" | "discard")
        || !plan.get("confirmed_at").is_some_and(|time| {
            (action == "repair" && time.is_null())
                || time.as_u64().is_some_and(|ms| ms <= MAX_SAFE_INTEGER)
        })
        || origin["operation_id"] != plan["operation_id"]
        || origin["phase"] != plan["base_phase"]
    {
        return Err("Invalid asset repair identity or phase");
    }

    let scope = plan
        .get("scope_import_id")
        .ok_or("Missing asset repair scope")?;
    let (entries, goal_is_new) = if origin["schema_version"] == 1 {
        super::import_batch::validate(origin)?;
        id(scope).ok_or("Invalid repair import ID")?;
        let item = origin["items"]
            .as_array()
            .and_then(|items| items.iter().find(|item| &item["import_id"] == scope))
            .ok_or("Repair import item is not in the batch")?;
        (
            item["entries"].as_array(),
            origin["phase"] == "committed"
                && matches!(
                    item["result_on_commit"].as_str(),
                    Some("new_saved" | "overwritten" | "identical")
                ),
        )
    } else {
        super::import_journal::validate(&origin.to_string(), operation_id)?;
        let expected = origin
            .get("import_id")
            .or_else(|| origin["verification"].get("import_id"))
            .unwrap_or(&Value::Null);
        if expected != scope || (!scope.is_null() && id(scope).is_none()) {
            return Err("Repair scope does not match the asset journal");
        }
        (origin["entries"].as_array(), origin["phase"] == "committed")
    };
    let entries = entries.ok_or("Missing original repair paths")?;
    let requested = plan["entries"]
        .as_array()
        .filter(|requested| requested.len() == entries.len())
        .ok_or("Repair must cover the complete source scope")?;
    let staged = format!("./cache/temp/asset_repair/{repair_id}/payload");
    let payload = id(scope).map(|id| format!("./cache/temp/asset_import/{id}/payload"));
    for (entry, original) in requested.iter().zip(entries) {
        let goal = &original[if goal_is_new {
            "new_sha256"
        } else {
            "previous_sha256"
        }];
        let before = entry
            .get("expected_before_sha256")
            .ok_or("Missing repair input digest")?;
        let after = entry
            .get("expected_after_sha256")
            .ok_or("Missing repair output digest")?;
        let source = entry.get("source_path").ok_or("Missing repair source")?;
        if entry.as_object().is_none_or(|entry| entry.len() != 5)
            || entry["path"] != original["destination_path"]
            || entry.get("import_id") != Some(scope)
            || (!before.is_null() && !hash(before))
            || (!after.is_null() && !hash(after))
            || (after != goal && (action != "discard" || !after.is_null() || before == goal))
        {
            return Err("Repair path or target does not match the original operation");
        }
        if before == after || after.is_null() {
            if !source.is_null() {
                return Err("Unchanged or removed paths cannot have a repair input");
            }
            continue;
        }
        let source = source.as_str().ok_or("Missing repair input path")?;
        let sibling = entries.iter().any(|sibling| {
            sibling["destination_path"] == source && sibling["destination_path"] != entry["path"]
        });
        if source != staged
            && payload.as_deref() != Some(source)
            && (goal_is_new || original["backup_path"] != source)
            && !sibling
        {
            return Err("Repair input is outside the operation scope");
        }
    }
    Ok(plan.clone())
}
