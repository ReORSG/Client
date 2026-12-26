use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Map, Value, json};

const MAX_SAFE_SIGNED: i64 = MAX_SAFE_INTEGER as i64;

pub fn be(data: &[u8], at: usize, size: usize) -> Result<u64, &'static str> {
    let bytes = data.get(at..at + size).ok_or("Invalid UTF value")?;
    Ok(bytes.iter().fold(0, |v, b| (v << 8) | u64::from(*b)))
}

struct Table<'a> {
    data: &'a [u8],
    strings: usize,
    data_at: usize,
    end: usize,
}
impl Table<'_> {
    fn string(&self, offset: usize) -> Result<&str, &'static str> {
        let start = self
            .strings
            .checked_add(offset)
            .ok_or("Invalid UTF string offset")?;
        if start >= self.data_at {
            return Err("Invalid UTF string offset");
        }
        let bytes = &self.data[start..self.data_at];
        let end = bytes
            .iter()
            .position(|b| *b == 0)
            .ok_or("Unterminated UTF string")?;
        std::str::from_utf8(&bytes[..end]).map_err(|_| "Invalid UTF string encoding")
    }
    fn value(&self, kind: u8, cursor: usize, limit: usize) -> Result<(Value, usize), &'static str> {
        let size = *([1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 4, 8]
            .get(kind as usize)
            .ok_or("Invalid UTF value")?);
        if cursor + size > limit {
            return Err("Invalid UTF value");
        }
        let bits = be(self.data, cursor, size)?;
        let value = match kind {
            0 | 2 | 4 | 6 => {
                if bits > MAX_SAFE_INTEGER {
                    return Err("UTF integer exceeds safe range");
                }
                json!(bits)
            }
            1 | 3 | 5 | 7 => {
                // Sign extension shifts the encoded high bit to i64's sign position and back.
                let shift = 64 - size * 8;
                let signed = ((bits << shift) as i64) >> shift;
                if !(-MAX_SAFE_SIGNED..=MAX_SAFE_SIGNED).contains(&signed) {
                    return Err("UTF integer exceeds safe range");
                }
                json!(signed)
            }
            8 | 9 => {
                let value = if kind == 8 {
                    f64::from(f32::from_bits(bits as u32))
                } else {
                    f64::from_bits(bits)
                };
                if !value.is_finite() {
                    return Err("Invalid UTF number");
                }
                json!(value)
            }
            10 => Value::String(self.string(bits as usize)?.to_owned()),
            11 => {
                let start = self
                    .data_at
                    .checked_add((bits >> 32) as usize)
                    .ok_or("Invalid UTF data bounds")?;
                let length = (bits & 0xffffffff) as usize;
                if start > self.end || length > self.end - start {
                    return Err("Invalid UTF data bounds");
                }
                json!(&self.data[start..start + length])
            }
            _ => return Err("Invalid UTF value"),
        };
        Ok((value, size))
    }
}

pub fn parse(data: &[u8]) -> Result<Value, &'static str> {
    if data.len() < 32 || !data.starts_with(b"@UTF") {
        return Err("Invalid USM UTF header");
    }
    let offset = |at, size| {
        be(data, at, size)
            .and_then(|v| usize::try_from(v + 8).map_err(|_| "Invalid USM UTF bounds"))
    };
    let end = offset(4, 4)?;
    let version = be(data, 8, 2)?;
    let rows_at = offset(10, 2)?;
    let strings = offset(12, 4)?;
    let data_at = offset(16, 4)?;
    let columns = be(data, 24, 2)? as usize;
    let row_size = be(data, 26, 2)? as usize;
    let rows = be(data, 28, 4)? as usize;
    let rows_end = rows
        .checked_mul(row_size)
        .and_then(|v| v.checked_add(rows_at))
        .ok_or("Invalid USM UTF bounds")?;
    if version > 1
        || columns == 0
        || rows == 0
        || rows_at < 32
        || rows_end > strings
        || strings > data_at
        || data_at > end
        || end > data.len()
    {
        return Err("Invalid USM UTF bounds");
    }
    let table = Table {
        data,
        strings,
        data_at,
        end,
    };
    let mut schema = 32;
    let mut row = rows_at;
    let mut result = Map::new();
    for _ in 0..columns {
        if schema + 5 > rows_at {
            return Err("Truncated UTF schema");
        }
        let flags = data[schema];
        let name = table.string(be(data, schema + 1, 4)? as usize)?;
        schema += 5;
        if result.contains_key(name) {
            return Err("Duplicate UTF column");
        }
        let storage = flags & 240;
        let kind = flags & 15;
        let value = match storage {
            16 => match kind {
                0..=9 => json!(0),
                10 => json!(""),
                11 => json!([]),
                _ => return Err("Invalid UTF zero type"),
            },
            48 | 112 => {
                let (value, size) = table.value(kind, schema, rows_at)?;
                schema += size;
                value
            }
            80 => {
                let (value, size) = table.value(kind, row, rows_at + row_size)?;
                row += size;
                value
            }
            _ => return Err("Unsupported UTF storage"),
        };
        result.insert(name.to_owned(), value);
    }
    Ok(Value::Object(result))
}
