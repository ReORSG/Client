//! Strict CSV decoding shared by the published numeric masters.

pub fn positioned_rows(
    text: &str,
    mut record: impl FnMut(usize, Vec<String>),
) -> Result<(), String> {
    scan_rows(text, |line, row| record(line, std::mem::take(row)))
}

pub(crate) fn scan_rows(
    text: &str,
    mut record: impl FnMut(usize, &mut Vec<String>),
) -> Result<(), String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut row = Vec::new();
    let mut field = String::new();
    let mut chars = text.chars().peekable();
    let mut quoted = false;
    let mut closed = false;
    let mut pending = false;
    let mut line = 1;
    let mut record_line = line;
    while let Some(ch) = chars.next() {
        pending = true;
        if quoted {
            if ch == '\n' {
                line += 1;
            }
            if ch != '"' {
                field.push(ch);
            } else if chars.peek() == Some(&'"') {
                chars.next();
                field.push('"');
            } else {
                quoted = false;
                closed = true;
            }
            continue;
        }
        match ch {
            '"' if field.is_empty() && !closed => quoted = true,
            ',' => {
                row.push(std::mem::take(&mut field));
                closed = false;
            }
            '\n' | '\r' => {
                if ch == '\r' && chars.next() != Some('\n') {
                    return Err("invalid_csv: bare carriage return".into());
                }
                row.push(std::mem::take(&mut field));
                record(record_line, &mut row);
                row.clear();
                line += 1;
                record_line = line;
                closed = false;
                pending = false;
            }
            '"' => return Err("invalid_csv: unexpected quote".into()),
            _ if closed => return Err("invalid_csv: data after closing quote".into()),
            _ => field.push(ch),
        }
    }
    if quoted {
        return Err("invalid_csv: unterminated quote".into());
    }
    if pending {
        row.push(field);
        record(record_line, &mut row);
    }
    Ok(())
}

pub fn records<const N: usize>(text: &str, header: [&str; N]) -> Result<Vec<[String; N]>, String> {
    let mut rows = Vec::new();
    let mut seen_header = false;
    let mut record_error = None;
    // Finish scanning even after a structural error: CSV syntax errors take precedence.
    scan_rows(text, |_, row| {
        if !seen_header {
            seen_header = true;
            if !matches_header(row, &header) {
                record_error = Some("invalid_csv: header or column order");
            }
        } else if record_error.is_none() {
            match <&mut [String; N]>::try_from(row.as_mut_slice()) {
                Ok(fields) => rows.push(fields.each_mut().map(std::mem::take)),
                Err(_) => record_error = Some("invalid_csv: column count"),
            }
        }
    })?;
    if !seen_header {
        record_error = Some("invalid_csv: header or column order");
    }
    record_error.map_or(Ok(rows), |error| Err(error.into()))
}

pub(crate) fn matches_header(row: &[String], header: &[&str]) -> bool {
    row.iter().map(String::as_str).eq(header.iter().copied())
}

pub fn integer<T: std::str::FromStr>(value: &str) -> Result<T, String> {
    if value.is_empty() || !value.bytes().all(|ch| ch.is_ascii_digit()) {
        return Err("invalid_csv: expected unsigned integer".into());
    }
    value
        .parse()
        .map_err(|_| "invalid_csv: integer out of range".into())
}

pub fn optional_level(value: &str) -> Result<Option<u8>, String> {
    if value.is_empty() {
        Ok(None)
    } else {
        integer(value).map(Some)
    }
}
