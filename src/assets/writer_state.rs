use super::browser_policy::local_path;
use crate::serialization::value::positive_safe_u64 as id;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub fn destination_paths(destinations: &Value) -> Result<Value, &'static str> {
    let destinations = destinations
        .as_array()
        .ok_or("Invalid asset writer destinations")?;
    let mut paths = BTreeSet::new();
    for value in destinations {
        let path = value.as_str().ok_or("Invalid asset writer destination")?;
        let relative = path
            .strip_prefix("./")
            .filter(|path| local_path(path))
            .ok_or("Invalid asset writer destination")?;
        paths.insert(path);
        for (index, _) in relative.match_indices('/') {
            paths.insert(&path[..index + 2]);
        }
    }
    Ok(serde_json::json!(paths))
}

pub fn validate(record: &Value) -> Result<Value, &'static str> {
    validate_record(record)?;
    Ok(record.clone())
}

pub fn stopped(record: &Value, path: &Value, operation: &Value) -> Result<Value, &'static str> {
    let tickets = validated_tickets(record)?;
    let known_operation = operation.is_null()
        || tickets
            .iter()
            .any(|ticket| ticket["operation_id"] == *operation);
    Ok(Value::Bool(
        known_operation
            && !tickets.iter().any(|ticket| {
                ticket["state"] == "issued" && (path.is_null() || covers_path(ticket, path))
            }),
    ))
}

pub fn batch_stopped(record: &Value, batch: &Value, paths: &Value) -> Result<Value, &'static str> {
    let tickets = validated_tickets(record)?;
    let paths = paths.as_array().ok_or("Invalid asset writer batch paths")?;
    let drained = tickets.iter().any(|ticket| {
        ticket["state"] == "drained"
            && ticket["operation_id"] == batch["operation_id"]
            && batch.get("job_id") == ticket.get("job_id")
            && batch.get("attempt_id") == ticket.get("attempt_id")
            && paths.iter().all(|path| covers_path(ticket, path))
    });
    Ok(Value::Bool(
        drained && !tickets.iter().any(|ticket| ticket["state"] == "issued"),
    ))
}

pub fn interrupted_epoch(record: &Value) -> Result<Value, &'static str> {
    let tickets = validated_tickets(record)?;
    if record["state"] != "recovering" && tickets.iter().any(|ticket| ticket["state"] == "issued") {
        return Ok(record["writer_epoch"].clone());
    }
    Ok(Value::Null)
}

pub fn begin_recovery(
    record: &Value,
    interrupted: &Value,
    epoch: &Value,
) -> Result<Value, &'static str> {
    validate_record(record)?;
    let previous = id(&record["writer_epoch"]).ok_or("Invalid asset writer state")?;
    if id(interrupted) != Some(previous)
        || epoch.as_f64().is_some_and(|epoch| epoch <= previous as f64)
    {
        return Ok(Value::Null);
    }
    // A writer may have drained its ticket after the interrupted epoch was observed.
    let mut updated = record.clone();
    updated["writer_epoch"] = epoch.clone();
    updated["state"] = Value::from("recovering");
    validate_record(&updated)?;
    Ok(updated)
}

fn covers_path(ticket: &Value, path: &Value) -> bool {
    ticket["paths"]
        .as_array()
        .is_some_and(|paths| paths.contains(path))
}

fn validate_record(record: &Value) -> Result<(), &'static str> {
    validated_tickets(record).map(|_| ())
}

fn validated_tickets(record: &Value) -> Result<&[Value], &'static str> {
    if record["schema_version"].as_u64() != Some(1)
        || id(&record["writer_epoch"]).is_none()
        || !matches!(
            record["state"].as_str(),
            Some("idle" | "active" | "draining" | "recovering")
        )
    {
        return Err("Invalid asset writer state");
    }
    let tickets = record["tickets"]
        .as_array()
        .ok_or("Invalid asset writer tickets")?;
    let mut previous_ticket = 0;
    for ticket in tickets {
        previous_ticket = validate_ticket(ticket, previous_ticket)?;
    }
    Ok(tickets)
}

pub fn issue(
    record: &Value,
    missing_on_fresh_store: bool,
    request: &Value,
) -> Result<Value, &'static str> {
    if !(missing_on_fresh_store && record.is_null())
        && validated_tickets(record)?
            .iter()
            .any(|ticket| ticket["state"] == "issued")
    {
        return Ok(Value::Null);
    }
    let epoch = &request["writer_epoch"];
    let identity =
        json!({"ticket_id": request["ticket_id"], "writer_epoch": epoch, "worker_slot": 0});
    let ticket = json!({
        "ticket_id": identity["ticket_id"],
        "writer_epoch": epoch,
        "worker_slot": identity["worker_slot"],
        "operation_id": request["operation_id"],
        "paths": request["paths"],
        "state": "issued",
        "job_id": request["job_id"],
        "attempt_id": request["attempt_id"],
    });
    let owner =
        json!({"schema_version": 1, "writer_epoch": epoch, "state": "active", "tickets": [ticket]});
    validate_record(&owner)?;
    Ok(json!({"owner": owner, "answer": identity}))
}

pub fn finish(record: &Value, identity: &Value) -> Result<Value, &'static str> {
    let mut updated = drain(record, identity)?;
    updated["state"] = Value::from("draining");
    Ok(updated)
}

pub fn drain(record: &Value, identity: &Value) -> Result<Value, &'static str> {
    validate_record(record)?;
    let ticket_id = id(&identity["ticket_id"]).ok_or("Invalid asset writer ticket ID")?;
    let mut updated = record.clone();
    let tickets = updated["tickets"]
        .as_array_mut()
        .ok_or("Invalid asset writer tickets")?;
    let index = tickets
        .binary_search_by_key(&ticket_id, |ticket| {
            ticket["ticket_id"].as_u64().unwrap_or(0)
        })
        .map_err(|_| "Asset writer ticket is missing")?;
    let ticket = &mut tickets[index];
    if ticket["writer_epoch"] != identity["writer_epoch"]
        || ticket["worker_slot"] != identity["worker_slot"]
        || ticket["state"] != "issued"
    {
        return Err("Asset writer ticket no longer matches its issuer");
    }
    ticket["state"] = Value::from("drained");
    Ok(updated)
}

fn validate_ticket(ticket: &Value, previous_ticket: u64) -> Result<u64, &'static str> {
    let ticket_id = id(&ticket["ticket_id"])
        .filter(|ticket_id| *ticket_id > previous_ticket)
        .ok_or("Invalid or unsorted asset writer ticket ID")?;
    if id(&ticket["writer_epoch"]).is_none()
        || id(&ticket["operation_id"]).is_none()
        || ticket["worker_slot"].as_u64().is_none_or(|slot| slot > 8)
        || !matches!(ticket["state"].as_str(), Some("issued" | "drained"))
    {
        return Err("Invalid asset writer ticket");
    }
    match (ticket.get("job_id"), ticket.get("attempt_id")) {
        (Some(Value::Null), Some(Value::Null)) => {}
        (Some(job), Some(attempt)) if id(job).is_some() && id(attempt).is_some() => {}
        _ => return Err("Invalid asset writer Job or attempt ID"),
    }
    let paths = ticket["paths"]
        .as_array()
        .ok_or("Invalid asset writer ticket paths")?;
    let mut previous_path = "";
    for path in paths {
        let path = path
            .as_str()
            .and_then(|path| path.strip_prefix("./"))
            .filter(|path| local_path(path) && *path > previous_path)
            .ok_or("Invalid or unsorted asset writer ticket path")?;
        previous_path = path;
    }
    Ok(ticket_id)
}
