use serde_json::{Value, json};

pub fn base64(text: &str) -> Result<Vec<u8>, &'static str> {
    let mut input: Vec<char> = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '\u{feff}')
        .collect();
    if input.len().is_multiple_of(4) {
        if input.last() == Some(&'=') {
            input.pop();
        }
        if input.last() == Some(&'=') {
            input.pop();
        }
    }
    if input.len() % 4 == 1 {
        return Err("Invalid base64 data");
    }
    let mut output = Vec::new();
    let mut accumulator = 0u32;
    let mut bits = 0;
    for c in input {
        let value = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            _ => return Err("Invalid base64 data"),
        };
        // Each base64 symbol appends six bits; emit the oldest eight whenever a byte is complete.
        accumulator = (accumulator << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((accumulator >> bits) as u8);
            accumulator &= (1 << bits) - 1;
        }
    }
    Ok(output)
}
pub fn decimal(text: &str) -> Result<f64, &'static str> {
    let text = text.trim();
    let value = if text.is_empty() {
        0.0
    } else if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        u64::from_str_radix(hex, 16).map_err(|_| "Invalid plist number")? as f64
    } else {
        text.parse::<f64>().map_err(|_| "Invalid plist number")?
    };
    if value.is_finite() {
        Ok(value)
    } else {
        Err("Invalid plist number")
    }
}
pub fn xml_tree(node: &Value) -> Result<Value, &'static str> {
    let value = scene_logic::plist::xml_tree(node)?;
    let mut remaining = usize::MAX;
    json_value(&value, &mut remaining, 0, |integer| json!(integer as f64))
}

pub fn binary(data: &[u8]) -> Result<Value, &'static str> {
    let value = scene_logic::plist::binary(data)?;
    // A binary plist can share subtrees. Allow extra work up to the Client's
    // JSON budget when expanding those references into the browser's tree.
    let mut remaining = data
        .len()
        .saturating_add(crate::serialization::json::MAX_JSON_BYTES);
    json_value(&value, &mut remaining, 0, |integer| json!(integer))
}

pub(crate) fn json_value(
    value: &scene_logic::plist::Value,
    remaining: &mut usize,
    depth: usize,
    integer: fn(i64) -> Value,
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
        Plist::Integer(value) => integer(*value),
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
                .map(|value| json_value(value, remaining, depth + 1, integer))
                .collect::<Result<_, _>>()?,
        ),
        Plist::Object(entries) => Value::Object(
            entries
                .iter()
                .map(|(key, value)| {
                    charge(remaining, key.len())?;
                    Ok((
                        key.clone(),
                        json_value(value, remaining, depth + 1, integer)?,
                    ))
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
