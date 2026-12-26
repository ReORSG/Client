use serde_json::{Value, json};

pub fn parse(data: &[u8]) -> Result<Value, String> {
    let value = scene_logic::plist::parse(data)?;
    // Binary plists can share subtrees. Bound expansion into JSON.
    let mut remaining = data
        .len()
        .saturating_add(crate::serialization::json::MAX_JSON_BYTES);
    json_value(&value, &mut remaining, 0).map_err(str::to_owned)
}
fn json_value(
    value: &scene_logic::plist::Value,
    remaining: &mut usize,
    depth: usize,
) -> Result<Value, &'static str> {
    use scene_logic::plist::Value as Plist;
    // Memoized binary objects can be encountered again deeper in the tree.
    if depth >= 128 {
        return Err("Plist JSON nesting limit exceeded");
    }
    charge(remaining, 1)?;
    Ok(match value {
        Plist::Null => Value::Null,
        Plist::Boolean(value) => json!(value),
        Plist::Integer(value) => json!(value),
        Plist::Real(value) => json!(value),
        Plist::Data(bytes) => {
            charge(remaining, bytes.len())?;
            json!(bytes)
        }
        Plist::String(value) => {
            charge(remaining, value.len())?;
            json!(value)
        }
        Plist::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| json_value(value, remaining, depth + 1))
                .collect::<Result<_, _>>()?,
        ),
        Plist::Object(entries) => Value::Object(
            entries
                .iter()
                .map(|(key, value)| {
                    charge(remaining, key.len())?;
                    Ok((key.clone(), json_value(value, remaining, depth + 1)?))
                })
                .collect::<Result<_, &'static str>>()?,
        ),
    })
}

fn charge(remaining: &mut usize, amount: usize) -> Result<(), &'static str> {
    *remaining = remaining
        .checked_sub(amount)
        .ok_or("Plist JSON expansion limit exceeded")?;
    Ok(())
}
