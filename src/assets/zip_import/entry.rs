use super::{Result, offset_end, u16_at, u32_at, u64_at};
use flate2::Crc;
use serde::{Deserialize, Serialize};

pub const CENTRAL_HEADER_SIZE: usize = 46;
pub const LOCAL_HEADER_SIZE: usize = 30;
const CENTRAL_SIGNATURE: u32 = 0x0201_4b50;
const LOCAL_SIGNATURE: u32 = 0x0403_4b50;
const DESCRIPTOR_SIGNATURE: u32 = 0x0807_4b50;
const DATA_DESCRIPTOR: u16 = 1 << 3;
const UTF8_NAMES: u16 = 1 << 11;
const UNICODE_PATH: u16 = 0x7075;
const CP437_HIGH: [char; 128] = [
    'Ç', 'ü', 'é', 'â', 'ä', 'à', 'å', 'ç', 'ê', 'ë', 'è', 'ï', 'î', 'ì', 'Ä', 'Å', 'É', 'æ', 'Æ',
    'ô', 'ö', 'ò', 'û', 'ù', 'ÿ', 'Ö', 'Ü', '¢', '£', '¥', '₧', 'ƒ', 'á', 'í', 'ó', 'ú', 'ñ', 'Ñ',
    'ª', 'º', '¿', '⌐', '¬', '½', '¼', '¡', '«', '»', '░', '▒', '▓', '│', '┤', '╡', '╢', '╖', '╕',
    '╣', '║', '╗', '╝', '╜', '╛', '┐', '└', '┴', '┬', '├', '─', '┼', '╞', '╟', '╚', '╔', '╩', '╦',
    '╠', '═', '╬', '╧', '╨', '╤', '╥', '╙', '╘', '╒', '╓', '╫', '╪', '┘', '┌', '█', '▄', '▌', '▐',
    '▀', 'α', 'ß', 'Γ', 'π', 'Σ', 'σ', 'µ', 'τ', 'Φ', 'Θ', 'Ω', 'δ', '∞', 'φ', 'ε', '∩', '≡', '±',
    '≥', '≤', '⌠', '⌡', '÷', '≈', '°', '∙', '·', '√', 'ⁿ', '²', '■', '\u{a0}',
];

#[derive(Deserialize, Serialize)]
pub struct Entry {
    pub path: String,
    raw_name: Vec<u8>,
    pub directory: bool,
    pub flags: u16,
    pub method: u16,
    pub crc: u32,
    pub compressed: u64,
    pub uncompressed: u64,
    pub header: u64,
    pub zip64_sizes: bool,
}

impl Entry {
    pub(super) fn raw_name_len(&self) -> usize {
        self.raw_name.len()
    }

    pub(super) fn has_descriptor(&self) -> bool {
        self.flags & DATA_DESCRIPTOR != 0
    }
}

pub fn central_record_size(bytes: &[u8]) -> Result<usize> {
    if u32_at(bytes, 0)? != CENTRAL_SIGNATURE {
        return Err("Invalid ZIP central entry signature");
    }
    Ok(CENTRAL_HEADER_SIZE
        + usize::from(u16_at(bytes, 28)?)
        + usize::from(u16_at(bytes, 30)?)
        + usize::from(u16_at(bytes, 32)?))
}

pub fn local_record_size(bytes: &[u8]) -> Result<usize> {
    if u32_at(bytes, 0)? != LOCAL_SIGNATURE {
        return Err("Invalid ZIP local entry signature");
    }
    Ok(LOCAL_HEADER_SIZE + usize::from(u16_at(bytes, 26)?) + usize::from(u16_at(bytes, 28)?))
}

#[derive(Default)]
struct Extra<'a> {
    zip64: &'a [u8],
    unicode_path: Option<&'a [u8]>,
}

fn extra_fields(bytes: &[u8]) -> Result<Extra<'_>> {
    let mut remaining = bytes;
    let mut zip64 = None;
    let mut unicode_path = None;
    while !remaining.is_empty() {
        let tag = u16_at(remaining, 0)?;
        let size = usize::from(u16_at(remaining, 2)?);
        let (record, rest) = remaining
            .split_at_checked(4 + size)
            .ok_or("Truncated ZIP extra field")?;
        if tag == 1 && zip64.replace(&record[4..]).is_some() {
            return Err("Duplicate ZIP64 extra field");
        }
        if tag == UNICODE_PATH && unicode_path.replace(&record[4..]).is_some() {
            return Err("Duplicate ZIP Unicode path field");
        }
        remaining = rest;
    }
    Ok(Extra {
        zip64: zip64.unwrap_or_default(),
        unicode_path,
    })
}

fn dimension(value: u32, zip64: &mut &[u8]) -> Result<u64> {
    if value != u32::MAX {
        return Ok(u64::from(value));
    }
    let result = u64_at(zip64, 0)?;
    *zip64 = &zip64[8..];
    offset_end(0, result)
}

fn safe_path(path: &str) -> Result<bool> {
    let directory = path.ends_with('/');
    let normalized = path.strip_suffix('/').unwrap_or(path);
    if normalized
        .chars()
        .any(|c| c.is_control() || matches!(c, '\\' | ':'))
        || normalized
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return Err("Unsafe ZIP entry path");
    }
    Ok(directory)
}

fn utf8(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes).map_err(|_| "Invalid UTF-8 ZIP path")
}

fn path(raw: &[u8], flags: u16, unicode: Option<&[u8]>) -> Result<(String, bool)> {
    let utf8_flag = flags & UTF8_NAMES != 0;
    let raw_path = if utf8_flag {
        utf8(raw)?.to_owned()
    } else {
        raw.iter()
            .map(|&byte| {
                if byte.is_ascii() {
                    char::from(byte)
                } else {
                    CP437_HIGH[usize::from(byte - 128)]
                }
            })
            .collect()
    };
    let directory = safe_path(&raw_path)?;
    let Some(unicode) = unicode else {
        return Ok((raw_path, directory));
    };
    let mut crc = Crc::new();
    crc.update(raw);
    if unicode.first() != Some(&1) || u32_at(unicode, 1)? != crc.sum() {
        return Err("Invalid ZIP Unicode path field");
    }
    let name = utf8(&unicode[5..])?;
    if safe_path(name)? != directory || (utf8_flag && name != raw_path) {
        return Err("ZIP Unicode path disagrees with the encoded entry name");
    }
    Ok((name.to_owned(), directory))
}

pub fn central_entry(bytes: &[u8]) -> Result<Entry> {
    let length = central_record_size(bytes)?;
    if bytes.len() != length {
        return Err("Invalid ZIP central entry length");
    }
    let flags = u16_at(bytes, 8)?;
    let method = u16_at(bytes, 10)?;
    let permitted_flags = DATA_DESCRIPTOR | UTF8_NAMES | if method == 8 { 0b110 } else { 0 };
    if flags & !permitted_flags != 0 || !matches!(method, 0 | 8) {
        return Err("Unsupported ZIP compression, encryption or flags");
    }
    let name_end = CENTRAL_HEADER_SIZE + usize::from(u16_at(bytes, 28)?);
    let extra_end = name_end + usize::from(u16_at(bytes, 30)?);
    let raw_name = &bytes[CENTRAL_HEADER_SIZE..name_end];
    let fields = extra_fields(&bytes[name_end..extra_end])?;
    let (path, directory) = path(raw_name, flags, fields.unicode_path)?;
    let attributes = u32_at(bytes, 38)?;
    let kind = (attributes >> 16) & 0o170000;
    let expected_kind = if directory { 0o040000 } else { 0o100000 };
    if (kind != 0 && kind != expected_kind)
        || attributes & 8 != 0
        || (!directory && attributes & 16 != 0)
    {
        return Err("ZIP entry is not an ordinary file or directory");
    }
    let mut extra = fields.zip64;
    let compressed32 = u32_at(bytes, 20)?;
    let uncompressed32 = u32_at(bytes, 24)?;
    let uncompressed = dimension(uncompressed32, &mut extra)?;
    let compressed = dimension(compressed32, &mut extra)?;
    let header = dimension(u32_at(bytes, 42)?, &mut extra)?;
    let disk = u16_at(bytes, 34)?;
    if (disk == u16::MAX && u32_at(extra, 0)? != 0) || (disk != u16::MAX && disk != 0) {
        return Err("Split ZIP archives are unsupported");
    }
    if (directory && uncompressed != 0) || (method == 0 && compressed != uncompressed) {
        return Err("Invalid ZIP entry sizes");
    }
    Ok(Entry {
        path,
        raw_name: raw_name.to_vec(),
        directory,
        flags,
        method,
        crc: u32_at(bytes, 16)?,
        compressed,
        uncompressed,
        header,
        zip64_sizes: compressed32 == u32::MAX || uncompressed32 == u32::MAX,
    })
}

pub fn package_central_entry(bytes: &[u8]) -> Result<Entry> {
    let entry = central_entry(bytes)?;
    let kind = (u32_at(bytes, 38)? >> 16) & 0o170000;
    if entry.directory
        || entry.zip64_sizes
        || entry.flags & DATA_DESCRIPTOR != 0
        || u16_at(bytes, 30)? != 0
        || u16_at(bytes, 32)? != 0
        || u16_at(bytes, 34)? != 0
        || kind != 0o100000
    {
        return Err("Unexpected ZIP package entry metadata");
    }
    Ok(entry)
}

#[derive(Serialize)]
pub struct Local {
    pub data: u64,
    pub end: u64,
    pub descriptor: bool,
    pub zip64: bool,
}

pub fn validate_local(entry: &Entry, bytes: &[u8], directory_offset: u64) -> Result<Local> {
    let length = local_record_size(bytes)?;
    if bytes.len() != length
        || entry.flags != u16_at(bytes, 6)?
        || entry.method != u16_at(bytes, 8)?
    {
        return Err("ZIP local header disagrees with the central directory");
    }
    let name_end = LOCAL_HEADER_SIZE + usize::from(u16_at(bytes, 26)?);
    let raw_name = &bytes[LOCAL_HEADER_SIZE..name_end];
    let fields = extra_fields(&bytes[name_end..])?;
    if raw_name != entry.raw_name
        || (fields.unicode_path.is_some()
            && path(raw_name, entry.flags, fields.unicode_path)?.0 != entry.path)
    {
        return Err("ZIP local entry name differs from the central directory");
    }
    let mut extra = fields.zip64;
    let local_zip64 = extra.len() >= 16;
    let raw_uncompressed = u32_at(bytes, 22)?;
    let raw_compressed = u32_at(bytes, 18)?;
    let uncompressed = dimension(raw_uncompressed, &mut extra)?;
    let compressed = dimension(raw_compressed, &mut extra)?;
    let crc = u32_at(bytes, 14)?;
    let descriptor = entry.flags & DATA_DESCRIPTOR != 0;
    if !(uncompressed == entry.uncompressed || descriptor && uncompressed == 0)
        || !(compressed == entry.compressed || descriptor && compressed == 0)
        || !(crc == entry.crc || descriptor && crc == 0)
    {
        return Err("ZIP local entry CRC or sizes differ from the central directory");
    }
    let data = offset_end(entry.header, length as u64)?;
    let end = offset_end(data, entry.compressed)?;
    if end > directory_offset {
        return Err("ZIP entry crosses the central directory");
    }
    let zip64 = entry.zip64_sizes
        || local_zip64
        || raw_uncompressed == u32::MAX
        || raw_compressed == u32::MAX;
    Ok(Local {
        data,
        end,
        descriptor,
        zip64,
    })
}

pub fn package_local_entry(entry: &Entry, bytes: &[u8], directory_offset: u64) -> Result<Local> {
    let local = validate_local(entry, bytes, directory_offset)?;
    if local.zip64 || local.descriptor || u16_at(bytes, 28)? != 0 {
        return Err("Unexpected ZIP package local header metadata");
    }
    Ok(local)
}

pub fn descriptor_size(entry: &Entry, bytes: &[u8], zip64: bool) -> Result<usize> {
    let length = if zip64 { 20 } else { 12 };
    for start in [4, 0] {
        if start == 4 && u32_at(bytes, 0) != Ok(DESCRIPTOR_SIGNATURE) {
            continue;
        }
        let Some(record) = bytes.get(start..start + length) else {
            continue;
        };
        let (compressed, uncompressed) = if zip64 {
            (u64_at(record, 4)?, u64_at(record, 12)?)
        } else {
            (u64::from(u32_at(record, 4)?), u64::from(u32_at(record, 8)?))
        };
        if u32_at(record, 0)? == entry.crc
            && compressed == entry.compressed
            && uncompressed == entry.uncompressed
        {
            return Ok(start + length);
        }
    }
    Err("Invalid ZIP data descriptor")
}
