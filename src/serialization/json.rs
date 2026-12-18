pub(crate) use scene_logic::json::parse_value;
pub use scene_logic::json::{MAX_JSON_BYTES, parse};

pub fn canonical_u32(text: &str) -> Result<u32, String> {
    let value: u32 = text.parse().map_err(|_| "invalid u32 ID")?;
    if !canonical_unsigned_spelling(text) {
        return Err("non-canonical ID".into());
    }
    Ok(value)
}

// After unsigned parsing, only a leading plus or redundant zeros can make the spelling noncanonical.
pub(crate) fn canonical_unsigned_spelling(text: &str) -> bool {
    !text.starts_with('+') && (text.len() == 1 || !text.starts_with('0'))
}

pub(crate) fn is_canonical_unsigned_decimal(text: &str) -> bool {
    !text.is_empty()
        && canonical_unsigned_spelling(text)
        && text.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn canonical_u64(text: &str) -> Option<u64> {
    text.parse()
        .ok()
        .filter(|_| canonical_unsigned_spelling(text))
}

pub(crate) fn canonical_positive_safe_u64(text: &str) -> Option<u64> {
    canonical_u64(text).filter(|id| (1..=super::value::MAX_SAFE_INTEGER).contains(id))
}
