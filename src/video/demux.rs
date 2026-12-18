use super::{mask::MIN_MASKED_PACKET_BYTES, utf};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Serialize)]
struct Packet {
    start: u64,
    end: u64,
    time: u64,
    rate: u64,
}

#[derive(Serialize)]
struct Stream {
    channel: u8,
    metadata: Value,
    packets: Vec<Packet>,
}

fn primary_stream(streams: &[Stream]) -> Option<&Stream> {
    streams
        .iter()
        .find(|stream| stream.channel == 0)
        .or_else(|| streams.first())
}

enum MetadataTarget {
    Container,
    Video(u8),
    Audio(u8),
}

#[derive(Default)]
pub struct Demux {
    at: u64,
    videos: Vec<Stream>,
    audios: Vec<Stream>,
    ignored: Vec<String>,
    pending: Option<MetadataTarget>,
}
impl Demux {
    pub fn header(&mut self, data: &[u8], total: u64) -> Result<Value, &'static str> {
        if self.pending.is_some() {
            return Err("USM metadata must precede next header");
        }
        if data.len() != 32 || total.saturating_sub(self.at) < 32 {
            return Err("Truncated USM chunk header");
        }
        let tag = std::str::from_utf8(&data[..4]).map_err(|_| "Invalid USM chunk tag")?;
        if self.at == 0 && tag != "CRID" {
            return Err("USM CRID header missing");
        }
        let size = utf::be(data, 4, 4)?;
        let offset = utf::be(data, 8, 2)?;
        let padding = utf::be(data, 10, 2)?;
        let channel = data[12];
        let kind = data[15] & 3;
        // Chunk offsets are relative to the position immediately after tag and size (8 bytes).
        let next = self.at + 8 + size;
        let start = self.at + 8 + offset;
        let end = next
            .checked_sub(padding)
            .ok_or("Invalid USM chunk bounds")?;
        if size < 24 || offset < 24 || next > total || start > end || end < self.at + 32 {
            return Err("Invalid USM chunk bounds");
        }
        self.pending = if tag == "@SFV" || tag == "@SFA" {
            let (streams, target) = if tag == "@SFV" {
                (&mut self.videos, MetadataTarget::Video(channel))
            } else {
                (&mut self.audios, MetadataTarget::Audio(channel))
            };
            let index = streams
                .iter()
                .position(|stream| stream.channel == channel)
                .unwrap_or_else(|| {
                    streams.push(Stream {
                        channel,
                        metadata: Value::Null,
                        packets: Vec::new(),
                    });
                    streams.len() - 1
                });
            if kind == 0 {
                streams[index].packets.push(Packet {
                    start,
                    end,
                    time: utf::be(data, 16, 4)?,
                    rate: utf::be(data, 20, 4)?,
                });
            }
            (kind == 1).then_some(target)
        } else if tag == "CRID" {
            (kind == 1 || self.at == 0).then_some(MetadataTarget::Container)
        } else {
            if !self.ignored.iter().any(|ignored| ignored == tag) {
                self.ignored.push(tag.to_owned());
            }
            None
        };
        self.at = next;
        let metadata = self.pending.is_some();
        Ok(json!({"next":next,"start":start,"end":end,"metadata":metadata}))
    }
    pub fn metadata(&mut self, data: &[u8]) -> Result<(), &'static str> {
        let value = utf::parse(data)?;
        let (streams, channel) = match self.pending.take().ok_or("Unexpected USM metadata")? {
            MetadataTarget::Container => return Ok(()),
            MetadataTarget::Video(channel) => (&mut self.videos, channel),
            MetadataTarget::Audio(channel) => (&mut self.audios, channel),
        };
        let stream = streams
            .iter_mut()
            .find(|stream| stream.channel == channel)
            .ok_or("Unknown USM stream")?;
        if !stream.metadata.is_null() {
            return Err("Duplicate USM stream header");
        }
        stream.metadata = value;
        Ok(())
    }
    pub fn finish(&self, total: u64) -> Result<Value, &'static str> {
        if self.at != total || self.pending.is_some() {
            return Err("Truncated USM input");
        }
        let video = primary_stream(&self.videos).ok_or("USM video stream unavailable")?;
        let audio = primary_stream(&self.audios);
        if video.metadata.is_null() || video.packets.is_empty() {
            return Err("USM video stream unavailable");
        }
        let m = &video.metadata;
        if !matches!(m["mpeg_codec"].as_u64(), Some(5 | 9)) {
            return Err("Unsupported USM video codec");
        }
        if ["width", "height", "framerate_n", "framerate_d"]
            .iter()
            .any(|k| {
                !m[k]
                    .as_f64()
                    .is_some_and(|v| v > 0.0 && v <= 9_007_199_254_740_991.0 && v.fract() == 0.0)
            })
        {
            return Err("Invalid USM video dimensions or frame rate");
        }
        // A short packet is unchanged by the mask, so decoding it cannot verify a key.
        let first_masked_packet = video
            .packets
            .iter()
            .position(|packet| packet.end - packet.start >= MIN_MASKED_PACKET_BYTES as u64);
        Ok(
            json!({"video":video,"audio":audio,"ignored":self.ignored,"videoChannels":self.videos.len(),"audioChannels":self.audios.len(),
                "firstMaskedPacket":first_masked_packet}),
        )
    }
}
