use super::{
    CENTRAL_HEADER_SIZE, Directory, Entry, LOCAL_HEADER_SIZE, Local, Result, central_entry,
    central_record_size, checked_order, descriptor_size, local_record_size, offset_end,
    validate_local,
};
use serde::Serialize;

// Bound browser reads even when the archive is many gigabytes.
const READ_WINDOW: u64 = 8 * 1024 * 1024;
const DESCRIPTOR_MAX: u64 = 24;

#[derive(Serialize)]
pub struct ReadRequest {
    pub offset: u64,
    pub size: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocatedEntry<'a> {
    entry: ExtractionEntry<'a>,
    data_offset: u64,
    record_end: u64,
}

// Only extraction metadata crosses the Worker boundary; the raw name and
// header validation fields are retained inside the inspector.
#[derive(Serialize)]
struct ExtractionEntry<'a> {
    path: &'a str,
    method: u16,
    crc: u32,
    compressed: u64,
    uncompressed: u64,
}

/// Retain metadata in Rust and inspect multiple records per browser read.
pub struct Inspection {
    directory: Directory,
    central_end: u64,
    central_offset: u64,
    entries: Vec<Entry>,
    locations: Vec<(u64, u64)>,
    pending: Option<Local>,
    expanded_size: u64,
}

impl Inspection {
    pub fn new(offset: u64, size: u64, count: u64) -> Result<Self> {
        let central_end = offset_end(offset, size)?;
        let directory = Directory::checked(offset, size, count, central_end)?;
        Ok(Self {
            directory,
            central_end,
            central_offset: offset,
            entries: Vec::new(),
            locations: Vec::new(),
            pending: None,
            expanded_size: 0,
        })
    }

    pub fn completed(&self) -> u64 {
        self.locations.len() as u64
    }

    fn local_offset(&self) -> Option<u64> {
        self.pending.as_ref().map(|local| local.end).or_else(|| {
            self.entries
                .get(self.locations.len())
                .map(|entry| entry.header)
        })
    }

    pub fn next_read(&self) -> Result<Option<ReadRequest>> {
        if self.central_offset < self.central_end {
            return Ok(Some(ReadRequest {
                offset: self.central_offset,
                size: (self.central_end - self.central_offset).min(READ_WINDOW) as usize,
            }));
        }
        let Some(start) = self.local_offset() else {
            return Ok(None);
        };
        if start >= self.directory.offset {
            return Err("Truncated ZIP local record or descriptor");
        }
        let limit = start.saturating_add(READ_WINDOW).min(self.directory.offset);
        // A window ends after the last nearby header, rather than reading the
        // entire compressed payload of an isolated, potentially huge entry.
        let remaining = &self.entries[self.locations.len()..];
        let nearby = remaining.partition_point(|entry| entry.header < limit);
        let mut end = if self.pending.is_some() {
            start.saturating_add(DESCRIPTOR_MAX).min(limit)
        } else {
            start
        };
        if let Some(entry) = remaining.get(..nearby).and_then(|entries| entries.last())
            && entry.header >= start
        {
            // Local record length = fixed header + filename length + extra field length (u16).
            let minimum_header = LOCAL_HEADER_SIZE as u64 + entry.raw_name_len() as u64;
            let header_end = entry.header + minimum_header + u64::from(u16::MAX);
            end = end.max(header_end.min(limit));
            if entry.has_descriptor() && entry.header + minimum_header + entry.compressed < limit {
                end = end.max((header_end + entry.compressed + DESCRIPTOR_MAX).min(limit));
            }
        }
        if end <= start {
            return Err("Invalid ZIP local read range");
        }
        Ok(Some(ReadRequest {
            offset: start,
            size: (end - start) as usize,
        }))
    }

    pub fn push(&mut self, bytes: &[u8]) -> Result<()> {
        let request = self
            .next_read()?
            .ok_or("ZIP inspection is already complete")?;
        if bytes.len() != request.size {
            return Err("Truncated ZIP inspection window");
        }
        if self.central_offset < self.central_end {
            self.inspect_central(bytes)
        } else {
            self.inspect_local(request.offset, bytes)
        }
    }

    fn inspect_central(&mut self, bytes: &[u8]) -> Result<()> {
        let mut consumed = 0;
        while (self.entries.len() as u64) < self.directory.count
            && bytes.len() - consumed >= CENTRAL_HEADER_SIZE
        {
            let size = central_record_size(&bytes[consumed..])?;
            let Some(record) = bytes.get(consumed..consumed + size) else {
                break;
            };
            let entry = central_entry(record)?;
            if offset_end(entry.header, LOCAL_HEADER_SIZE as u64)? > self.directory.offset {
                return Err("ZIP local header crosses the central directory");
            }
            self.expanded_size = offset_end(self.expanded_size, entry.uncompressed)?;
            self.entries.push(entry);
            consumed += size;
        }
        if consumed == 0 {
            return Err("Truncated ZIP central directory record");
        }
        self.central_offset = offset_end(self.central_offset, consumed as u64)?;
        let complete = self.central_offset == self.central_end;
        if complete != (self.entries.len() as u64 == self.directory.count) {
            return Err("ZIP central directory size does not match its entries");
        }
        if complete {
            // Physical order allows adjacent local records to share the same Blob read.
            self.entries.sort_unstable_by_key(|entry| entry.header);
        }
        Ok(())
    }

    fn inspect_local(&mut self, start: u64, bytes: &[u8]) -> Result<()> {
        while let Some(offset) = self.local_offset() {
            let relative = offset.checked_sub(start).ok_or("Overlapping ZIP entry")?;
            if relative >= bytes.len() as u64 {
                break;
            }
            let tail = &bytes[relative as usize..];
            let entry = &self.entries[self.locations.len()];
            if let Some(local) = self.pending.as_ref() {
                let size = DESCRIPTOR_MAX.min(self.directory.offset - offset) as usize;
                let Some(descriptor) = tail.get(..size) else {
                    break;
                };
                let end = offset_end(
                    offset,
                    descriptor_size(entry, descriptor, local.zip64)? as u64,
                )?;
                self.locations.push((local.data, end));
                self.pending = None;
                continue;
            }
            if self
                .locations
                .last()
                .is_some_and(|(_, end)| entry.header < *end)
            {
                return Err("Overlapping ZIP entry");
            }
            if tail.len() < LOCAL_HEADER_SIZE {
                break;
            }
            let size = local_record_size(tail)?;
            let Some(record) = tail.get(..size) else {
                break;
            };
            let local = validate_local(entry, record, self.directory.offset)?;
            if local.descriptor {
                self.pending = Some(local);
            } else {
                self.locations.push((local.data, local.end));
            }
        }
        if self.local_offset() == Some(start) {
            return Err("Truncated ZIP local record or descriptor");
        }
        Ok(())
    }

    pub fn finish(&self) -> Result<Vec<LocatedEntry<'_>>> {
        if self.central_offset != self.central_end || self.locations.len() != self.entries.len() {
            return Err("Incomplete ZIP inspection");
        }
        let ranges: Vec<_> = self
            .entries
            .iter()
            .zip(&self.locations)
            .map(|(entry, (_, end))| (entry.path.as_str(), entry.header, *end))
            .collect();
        let order = checked_order(&ranges, self.directory.offset)?;
        Ok(order
            .into_iter()
            .filter_map(|index| {
                let entry = &self.entries[index];
                let (data_offset, record_end) = self.locations[index];
                (!entry.directory).then_some(LocatedEntry {
                    entry: ExtractionEntry {
                        path: &entry.path,
                        method: entry.method,
                        crc: entry.crc,
                        compressed: entry.compressed,
                        uncompressed: entry.uncompressed,
                    },
                    data_offset,
                    record_end,
                })
            })
            .collect())
    }
}
