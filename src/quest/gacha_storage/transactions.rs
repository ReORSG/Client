use super::receipts::receipt_with_history;
use super::{PENDING_REWARD, commit, history, preflight, preflight_with_inventory, receipt};
use crate::quest::storage::{economy_inventory, pending};
use serde_json::{Value, json};

fn snapshot(state: &Value, inventory: &Value, history: Value) -> Value {
    json!({"inventory":inventory, "balances":state["balances"], "history":history})
}

pub(in crate::quest) fn economy_snapshot(state: &Value) -> Result<Value, &'static str> {
    Ok(snapshot(state, economy_inventory(state)?, history(state)?))
}

pub(in crate::quest) fn inventory(state: &Value) -> Result<&Value, &'static str> {
    if pending(state)? {
        return Err(PENDING_REWARD);
    }
    economy_inventory(state)
}

pub(in crate::quest) fn receipt_snapshot(
    state: &Value,
    args: &Value,
) -> Result<Value, &'static str> {
    let inventory = economy_inventory(state)?;
    if args[1] == true {
        let (receipt, history) = receipt_with_history(state, &args[0])?;
        let mut result = snapshot(state, inventory, history);
        result["receipt"] = receipt;
        return Ok(result);
    }
    let receipt = receipt(state, &args[0])?;
    if receipt.is_null() {
        Ok(Value::Null)
    } else {
        Ok(json!({"inventory":inventory, "receipt":receipt}))
    }
}

pub(in crate::quest) fn inventory_quote(
    state: &Value,
    args: &Value,
) -> Result<Value, &'static str> {
    let inventory = inventory(state)?;
    let quote = if args[0].is_null() {
        Value::Null
    } else {
        preflight_with_inventory(state, args, || Ok(inventory))?
    };
    Ok(json!({"inventory":inventory, "quote":quote}))
}

pub(in crate::quest) fn commit_quoted(
    state: &mut Value,
    args: &Value,
) -> Result<Value, &'static str> {
    preflight(state, &args[0])?;
    let receipt = commit(state, &args[1])?;
    Ok(json!({"receipt":receipt, "inventory":economy_inventory(state)?}))
}
