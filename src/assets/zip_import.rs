//! ZIP metadata validation. The browser supplies bounded slices from the selected Blob.
use serde::Serialize;

#[path = "zip_import/entry.rs"]
mod entry;
#[path = "zip_import/inflate.rs"]
mod inflate;
#[path = "zip_import/inspection.rs"]
mod inspection;
pub use entry::{
    CENTRAL_HEADER_SIZE, Entry, LOCAL_HEADER_SIZE, Local, central_entry, central_record_size,
    descriptor_size, local_record_size, validate_local,
};
pub use entry::{package_central_entry, package_local_entry};
pub use inflate::{CHUNK_SIZE, Inflate};
pub use inspection::Inspection;

const END_SIGNATURE: u32 = 0x0605_4b50;
const ZIP64_END_SIGNATURE: u32 = 0x0606_4b50;
const LOCATOR_SIGNATURE: u32 = 0x0706_4b50;
const END_SIZE: usize = 22;
const LOCATOR_SIZE: usize = 20;
pub const END_WINDOW: usize = END_SIZE + u16::MAX as usize + LOCATOR_SIZE;
pub const ZIP64_END_SIZE: usize = 56;
// JavaScript integers are exact through 2^53 - 1.
pub(crate) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub type Result<T> = std::result::Result<T, &'static str>;

fn field<const N: usize>(bytes: &[u8], offset: usize) -> Result<[u8; N]> {
    bytes
        .get(offset..)
        .and_then(|tail| tail.first_chunk::<N>())
        .copied()
        .ok_or("Truncated ZIP header")
}

fn u16_at(bytes: &[u8], offset: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(field(bytes, offset)?))
}

fn u32_at(bytes: &[u8], offset: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(field(bytes, offset)?))
}

fn u64_at(bytes: &[u8], offset: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(field(bytes, offset)?))
}

pub fn offset_end(offset: u64, size: u64) -> Result<u64> {
    offset
        .checked_add(size)
        .filter(|&value| value <= MAX_SAFE_INTEGER)
        .ok_or("ZIP offset exceeds the browser safe integer range")
}

#[derive(Serialize)]
pub struct Directory {
    pub offset: u64,
    pub size: u64,
    pub count: u64,
}

impl Directory {
    fn checked(offset: u64, size: u64, count: u64, end: u64) -> Result<Self> {
        if offset_end(offset, size)? != end || count > size / 46 || (count == 0 && size != 0) {
            return Err("Invalid ZIP central directory range or entry count");
        }
        Ok(Self {
            offset,
            size,
            count,
        })
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum End {
    Standard(Directory),
    Zip64 {
        zip64_offset: u64,
        locator_offset: u64,
    },
}

pub fn archive_end(bytes: &[u8], total: u64) -> Result<End> {
    let base = total
        .checked_sub(bytes.len().try_into().map_err(|_| "Invalid ZIP size")?)
        .ok_or("Truncated ZIP end record")?;
    offset_end(0, total)?;
    let end_offset = bytes
        .len()
        .checked_sub(END_SIZE)
        .ok_or("Missing ZIP end record")?;
    let record_offset = (0..=end_offset)
        .rev()
        .find(|&index| {
            u32_at(bytes, index) == Ok(END_SIGNATURE)
                && u16_at(bytes, index + 20)
                    .is_ok_and(|length| end_offset - index == usize::from(length))
        })
        .ok_or("Missing ZIP end record")?;
    let record = &bytes[record_offset..];
    let on_disk = u16_at(record, 8)?;
    let count = u16_at(record, 10)?;
    let size = u32_at(record, 12)?;
    let offset = u32_at(record, 16)?;
    if u16_at(record, 4)? != 0 || u16_at(record, 6)? != 0 || on_disk != count {
        return Err("Split ZIP archives are unsupported");
    }
    let locator_start = record_offset.checked_sub(LOCATOR_SIZE);
    let has_locator =
        locator_start.is_some_and(|start| u32_at(bytes, start) == Ok(LOCATOR_SIGNATURE));
    if !has_locator && count != u16::MAX && size != u32::MAX && offset != u32::MAX {
        return Directory::checked(
            u64::from(offset),
            u64::from(size),
            u64::from(count),
            base + record_offset as u64,
        )
        .map(End::Standard);
    }
    let start = locator_start.ok_or("Missing ZIP64 locator")?;
    let locator = &bytes[start..record_offset];
    if u32_at(locator, 0)? != LOCATOR_SIGNATURE
        || u32_at(locator, 4)? != 0
        || u32_at(locator, 16)? != 1
    {
        return Err("Invalid ZIP64 locator or split archive");
    }
    let zip64_offset = u64_at(locator, 8)?;
    let locator_offset = base + start as u64;
    if offset_end(zip64_offset, ZIP64_END_SIZE as u64)? > locator_offset {
        return Err("Invalid ZIP64 end record offset");
    }
    Ok(End::Zip64 {
        zip64_offset,
        locator_offset,
    })
}

pub fn package_directory(bytes: &[u8], total: u64) -> Result<Directory> {
    if bytes.len() != END_SIZE {
        return Err("Invalid package end record");
    }
    match archive_end(bytes, total)? {
        End::Standard(directory) if directory.count > 0 => Ok(directory),
        _ => Err("The package must be nonempty, single-disk and non-ZIP64"),
    }
}

pub fn zip64_directory(bytes: &[u8], offset: u64, locator: u64) -> Result<Directory> {
    let record_size = u64_at(bytes, 4)?;
    if u32_at(bytes, 0)? != ZIP64_END_SIGNATURE
        || record_size < 44
        || offset_end(offset_end(offset, 12)?, record_size)? != locator
        || u32_at(bytes, 16)? != 0
        || u32_at(bytes, 20)? != 0
        || u64_at(bytes, 24)? != u64_at(bytes, 32)?
    {
        return Err("Invalid ZIP64 end record or split archive");
    }
    Directory::checked(
        u64_at(bytes, 48)?,
        u64_at(bytes, 40)?,
        u64_at(bytes, 32)?,
        offset,
    )
}

pub fn checked_order(entries: &[(impl AsRef<str>, u64, u64)], central: u64) -> Result<Vec<usize>> {
    let mut ranges: Vec<_> = entries
        .iter()
        .map(|(_, start, end)| (*start, *end))
        .collect();
    ranges.sort_unstable();
    let mut previous_end = 0;
    for (start, end) in ranges {
        if start < previous_end || start >= end || end > central {
            return Err("Overlapping or out-of-range ZIP entry");
        }
        previous_end = end;
    }
    let mut order: Vec<_> = (0..entries.len()).collect();
    order.sort_unstable_by(|&a, &b| {
        entries[a]
            .0
            .as_ref()
            .trim_end_matches('/')
            .cmp(entries[b].0.as_ref().trim_end_matches('/'))
    });
    if order.windows(2).any(|pair| {
        entries[pair[0]].0.as_ref().trim_end_matches('/')
            == entries[pair[1]].0.as_ref().trim_end_matches('/')
    }) {
        return Err("Duplicate ZIP entry path");
    }
    order.sort_unstable_by(|&a, &b| entries[a].0.as_ref().cmp(entries[b].0.as_ref()));
    Ok(order)
}
