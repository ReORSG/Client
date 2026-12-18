pub mod base64url;
pub mod csv;
pub mod json;
pub mod value;

pub(crate) fn valid_sha256(value: &str) -> bool {
    valid_lower_hex(value, 64)
}

pub(crate) fn valid_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
