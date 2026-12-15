use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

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
    scene_logic::plist::xml_tree(node).map(|value| xml_value(&value))
}

// The existing browser atlas adapter consumes JSON and expects plist data as byte arrays.
fn xml_value(value: &scene_logic::plist::Value) -> Value {
    use scene_logic::plist::Value as Plist;
    match value {
        Plist::Null => Value::Null,
        Plist::Boolean(value) => json!(value),
        Plist::Integer(value) => json!(*value as f64),
        Plist::Real(value) => json!(value),
        Plist::Data(bytes) => json!(bytes),
        Plist::String(value) => json!(value),
        Plist::Array(values) => Value::Array(values.iter().map(|value| xml_value(value)).collect()),
        Plist::Object(entries) => Value::Object(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), xml_value(value)))
                .collect(),
        ),
    }
}

struct Binary<'a> {
    data: &'a [u8],
    table: usize,
    count: usize,
    offset_size: usize,
    ref_size: usize,
    memo: BTreeMap<usize, Value>,
    visiting: BTreeSet<usize>,
}
fn uint(data: &[u8], at: usize, size: usize) -> Result<u64, &'static str> {
    if !(1..=8).contains(&size) {
        return Err("Invalid plist integer bounds");
    }
    let end = at.checked_add(size).ok_or("Invalid plist integer bounds")?;
    let bytes = data.get(at..end).ok_or("Invalid plist integer bounds")?;
    let n = bytes.iter().fold(0u64, |n, b| (n << 8) | u64::from(*b));
    if n > MAX_SAFE_INTEGER {
        return Err("Plist integer exceeds safe range");
    }
    Ok(n)
}
impl Binary<'_> {
    fn require(&self, at: usize, size: usize) -> Result<&[u8], &'static str> {
        if at > self.table || size > self.table - at {
            return Err("Truncated plist object");
        }
        Ok(&self.data[at..at + size])
    }
    fn reference(&mut self, at: usize) -> Result<Value, &'static str> {
        let id = usize::try_from(uint(self.data, at, self.ref_size)?)
            .map_err(|_| "Invalid plist reference")?;
        self.parse(id)
    }
    fn parse(&mut self, id: usize) -> Result<Value, &'static str> {
        if let Some(value) = self.memo.get(&id) {
            return Ok(value.clone());
        }
        if id >= self.count || !self.visiting.insert(id) {
            return Err("Invalid or cyclic plist reference");
        }
        let mut at = usize::try_from(uint(
            self.data,
            self.table + id * self.offset_size,
            self.offset_size,
        )?)
        .map_err(|_| "Invalid plist object offset")?;
        if at < 8 || at >= self.table {
            return Err("Invalid plist object offset");
        }
        let tag = self.data[at];
        at += 1;
        let kind = tag >> 4;
        let mut length = usize::from(tag & 15);
        if [4, 5, 6, 10, 13].contains(&kind) && length == 15 {
            let marker = self.require(at, 1)?[0];
            at += 1;
            if marker >> 4 != 1 {
                return Err("Invalid plist length");
            }
            let size = 1usize << (marker & 15);
            self.require(at, size)?;
            length =
                usize::try_from(uint(self.data, at, size)?).map_err(|_| "Invalid plist length")?;
            at += size;
        }
        let value = self.value(kind, tag, at, length)?;
        self.visiting.remove(&id);
        self.memo.insert(id, value.clone());
        Ok(value)
    }
    fn value(
        &mut self,
        kind: u8,
        tag: u8,
        at: usize,
        length: usize,
    ) -> Result<Value, &'static str> {
        match kind {
            0 => match tag {
                0 => Ok(Value::Null),
                8 => Ok(json!(false)),
                9 => Ok(json!(true)),
                _ => Err("Unsupported plist scalar"),
            },
            1 => {
                let size = 1usize << length;
                let bytes = self.require(at, size)?;
                if size == 8 && bytes[0] >= 128 {
                    let n = i64::from_be_bytes(
                        bytes
                            .try_into()
                            .map_err(|_| "Invalid plist integer bounds")?,
                    );
                    if n < -(MAX_SAFE_INTEGER as i64) {
                        return Err("Plist integer out of range");
                    }
                    Ok(json!(n))
                } else {
                    Ok(json!(uint(self.data, at, size)?))
                }
            }
            2 => {
                let bytes = self.require(at, 1usize << length)?;
                let n = match bytes.len() {
                    4 => f64::from(f32::from_be_bytes(
                        bytes.try_into().map_err(|_| "Unsupported plist real")?,
                    )),
                    8 => {
                        f64::from_be_bytes(bytes.try_into().map_err(|_| "Unsupported plist real")?)
                    }
                    _ => return Err("Unsupported plist real"),
                };
                if !n.is_finite() {
                    return Err("Nonfinite plist real");
                }
                Ok(json!(n))
            }
            4 => Ok(json!(self.require(at, length)?)),
            5 => Ok(json!(
                std::str::from_utf8(self.require(at, length)?)
                    .map_err(|_| "Invalid plist string")?
            )),
            6 => {
                let bytes =
                    self.require(at, length.checked_mul(2).ok_or("Truncated plist object")?)?;
                let words = bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| u16::from_be_bytes(*b))
                    .collect::<Vec<_>>();
                Ok(json!(
                    String::from_utf16(&words).map_err(|_| "Invalid plist string")?
                ))
            }
            10 => {
                self.require(
                    at,
                    length
                        .checked_mul(self.ref_size)
                        .ok_or("Truncated plist object")?,
                )?;
                (0..length)
                    .map(|i| self.reference(at + i * self.ref_size))
                    .collect::<Result<Vec<_>, _>>()
                    .map(|v| json!(v))
            }
            13 => {
                self.require(
                    at,
                    length
                        .checked_mul(self.ref_size * 2)
                        .ok_or("Truncated plist object")?,
                )?;
                let mut map = Map::new();
                for i in 0..length {
                    let key = self.reference(at + i * self.ref_size)?;
                    let key = key.as_str().ok_or("Invalid plist dictionary key")?;
                    if map.contains_key(key) {
                        return Err("Invalid plist dictionary key");
                    }
                    map.insert(
                        key.to_owned(),
                        self.reference(at + (length + i) * self.ref_size)?,
                    );
                }
                Ok(Value::Object(map))
            }
            _ => Err("Unsupported binary plist object"),
        }
    }
}
pub fn binary(data: &[u8]) -> Result<Value, &'static str> {
    if data.len() < 40 || !data.starts_with(b"bplist00") {
        return Err("Invalid binary plist");
    }
    let trailer = data.len() - 32;
    let offset_size = usize::from(data[trailer + 6]);
    let ref_size = usize::from(data[trailer + 7]);
    let offset = |at| usize::try_from(uint(data, at, 8)?).map_err(|_| "Invalid plist trailer");
    let count = offset(trailer + 8)?;
    let root = offset(trailer + 16)?;
    let table = offset(trailer + 24)?;
    let end = count
        .checked_mul(offset_size)
        .and_then(|n| table.checked_add(n))
        .ok_or("Invalid plist trailer")?;
    if count == 0
        || root >= count
        || ![1, 2, 4, 8].contains(&ref_size)
        || ![1, 2, 4, 8].contains(&offset_size)
        || table < 8
        || end > trailer
    {
        return Err("Invalid plist trailer");
    }
    Binary {
        data,
        table,
        count,
        offset_size,
        ref_size,
        memo: BTreeMap::new(),
        visiting: BTreeSet::new(),
    }
    .parse(root)
}
