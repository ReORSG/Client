use crate::serialization::value::is_positive_safe_integer;

const VARINT_PAYLOAD_BITS: u32 = 7;
const VARINT_PAYLOAD_MASK: u8 = 0x7f;
const VARINT_CONTINUATION: u8 = 0x80;
const MAX_VARINT_BYTES: u32 = 10;

pub struct FrameDecoder {
    maximum: u64,
    length: u64,
    prefix_bytes: u32,
    frame: Option<Vec<u8>>,
    chunk: Vec<u8>,
    offset: usize,
}

impl FrameDecoder {
    pub fn new(maximum: f64) -> Result<Self, &'static str> {
        if !is_positive_safe_integer(maximum) {
            return Err("invalid_stream_configuration");
        }
        Ok(Self {
            maximum: maximum as u64,
            length: 0,
            prefix_bytes: 0,
            frame: None,
            chunk: Vec::new(),
            offset: 0,
        })
    }

    pub fn set_chunk(&mut self, chunk: Vec<u8>) -> Result<(), &'static str> {
        if self.offset != self.chunk.len() {
            return Err("unconsumed_stream_chunk");
        }
        self.chunk = chunk;
        self.offset = 0;
        Ok(())
    }

    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>, &'static str> {
        while self.offset < self.chunk.len() {
            if let Some(frame) = &mut self.frame {
                let count =
                    (self.length as usize - frame.len()).min(self.chunk.len() - self.offset);
                frame.extend_from_slice(&self.chunk[self.offset..self.offset + count]);
                self.offset += count;
            } else {
                let byte = self.chunk[self.offset];
                self.offset += 1;
                self.prefix(byte)?;
            }
            if self
                .frame
                .as_ref()
                .is_some_and(|frame| frame.len() as u64 == self.length)
            {
                self.length = 0;
                self.prefix_bytes = 0;
                return Ok(self.frame.take());
            }
        }
        self.chunk.clear();
        self.offset = 0;
        Ok(None)
    }

    fn prefix(&mut self, byte: u8) -> Result<(), &'static str> {
        self.prefix_bytes += 1;
        if self.prefix_bytes > MAX_VARINT_BYTES
            || (self.prefix_bytes == MAX_VARINT_BYTES && byte > 1)
        {
            return Err("invalid_protobuf_length");
        }
        // Varint length = sum((byte & 0x7f) << (7 * byte index)), without JS Number rounding.
        self.length |= u64::from(byte & VARINT_PAYLOAD_MASK)
            << ((self.prefix_bytes - 1) * VARINT_PAYLOAD_BITS);
        if self.length > self.maximum {
            return Err("stream_memory_budget_exceeded");
        }
        if byte & VARINT_CONTINUATION != 0 {
            return Ok(());
        }
        if self.prefix_bytes > 1 && byte == 0 {
            return Err("noncanonical_protobuf_length");
        }
        let length = usize::try_from(self.length).map_err(|_| "stream_memory_budget_exceeded")?;
        let mut frame = Vec::new();
        frame
            .try_reserve_exact(length)
            .map_err(|_| "stream_memory_budget_exceeded")?;
        self.frame = Some(frame);
        Ok(())
    }

    pub fn finish(&self) -> Result<(), &'static str> {
        if self.frame.is_some() || self.prefix_bytes != 0 || self.offset != self.chunk.len() {
            return Err("truncated_protobuf_stream");
        }
        Ok(())
    }
}
