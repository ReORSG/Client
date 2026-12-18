use super::{Result, offset_end};
use flate2::{Crc, Decompress, FlushDecompress, Status};

pub const CHUNK_SIZE: usize = 1 << 20;

pub struct Inflate {
    deflate: Option<Decompress>,
    compressed: u64,
    uncompressed: u64,
    consumed: u64,
    written: u64,
    crc: Crc,
    expected_crc: u32,
    ended: bool,
}

impl Inflate {
    pub fn new(method: u16, compressed: u64, uncompressed: u64, expected_crc: u32) -> Result<Self> {
        let deflate = match method {
            0 if compressed == uncompressed => None,
            8 => Some(Decompress::new(false)),
            _ => return Err("Unsupported ZIP compression method or Stored size"),
        };
        offset_end(0, compressed)?;
        offset_end(0, uncompressed)?;
        Ok(Self {
            deflate,
            compressed,
            uncompressed,
            consumed: 0,
            written: 0,
            crc: Crc::new(),
            expected_crc,
            ended: false,
        })
    }

    pub fn consumed(&self) -> u64 {
        self.consumed
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    pub fn push(&mut self, input: &[u8]) -> Result<Vec<u8>> {
        if self.ended
            || input.len() > CHUNK_SIZE
            || offset_end(self.consumed, input.len() as u64)? > self.compressed
        {
            return Err("ZIP input exceeds the declared compressed size");
        }
        let (input_size, output, ended) = if let Some(decoder) = &mut self.deflate {
            let before_in = decoder.total_in();
            let before_out = decoder.total_out();
            // Reserve one byte beyond the remaining declared output to detect a size overrun.
            let remaining = (self.uncompressed - self.written + 1).min(CHUNK_SIZE as u64);
            let mut output = vec![0; remaining as usize];
            let status = decoder
                .decompress(input, &mut output, FlushDecompress::None)
                .map_err(|_| "Invalid ZIP Deflate stream")?;
            output.truncate((decoder.total_out() - before_out) as usize);
            (
                decoder.total_in() - before_in,
                output,
                status == Status::StreamEnd,
            )
        } else {
            let length = input.len() as u64;
            (
                length,
                input.to_vec(),
                self.consumed + length == self.compressed,
            )
        };
        if input_size == 0 && output.is_empty() && !ended {
            return Err("Truncated ZIP compressed stream");
        }
        self.consumed += input_size;
        self.written = offset_end(self.written, output.len() as u64)?;
        if self.written > self.uncompressed {
            return Err("ZIP output exceeds the declared uncompressed size");
        }
        self.crc.update(&output);
        self.ended = ended;
        if ended
            && (self.consumed != self.compressed
                || self.written != self.uncompressed
                || self.crc.sum() != self.expected_crc)
        {
            return Err("ZIP entry size or CRC32 mismatch");
        }
        Ok(output)
    }
}
