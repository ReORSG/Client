//! Non-encrypted ADX decoding, independent of browser and Worker APIs.

const HEADER_BYTES: usize = 20;
const BLOCK_BYTES: usize = 18;
const SAMPLES_PER_BLOCK: usize = 32;
const OUTPUT_CHANNELS: usize = 2;
const HISTORY_OFFSET: usize = 24;
const SIGNATURE: &[u8] = b"(c)CRI";
const PCM_MIN: f64 = -32768.0;
const PCM_MAX: f64 = 32767.0;
const PCM_SCALE: f64 = 32768.0;
const PREDICTION_SCALE: f64 = 4096.0;
const FIXED_FILTERS: [(f64, f64); 4] = [
    (0.0, 0.0),
    (3840.0, 0.0),
    (7360.0, -3328.0),
    (6272.0, -3520.0),
];

fn u16_at(bytes: &[u8], at: usize) -> Result<u16, String> {
    let value = bytes.get(at..at + 2).ok_or("Truncated ADX header")?;
    Ok(u16::from_be_bytes([value[0], value[1]]))
}

fn u32_at(bytes: &[u8], at: usize) -> Result<u32, String> {
    let value = bytes.get(at..at + 4).ok_or("Truncated ADX header")?;
    Ok(u32::from_be_bytes([value[0], value[1], value[2], value[3]]))
}

pub struct AdxDecoder {
    bytes: Vec<u8>,
    start: usize,
    encoding: u8,
    channels: usize,
    rate: u32,
    count: usize,
    version: u16,
    coefficients: (f64, f64),
    initial_history: Vec<(f64, f64)>,
    history: Vec<(f64, f64)>,
    position: usize,
    at: usize,
}

impl AdxDecoder {
    pub fn new(bytes: Vec<u8>) -> Result<Self, String> {
        if bytes.len() < HEADER_BYTES || u16_at(&bytes, 0)? != 0x8000 {
            return Err("Invalid ADX signature".into());
        }
        let start = usize::from(u16_at(&bytes, 2)?) + 4;
        let encoding = bytes[4];
        let channels = usize::from(bytes[7]);
        let rate = u32_at(&bytes, 8)?;
        let count = u32_at(&bytes, 12)? as usize;
        let version = u16_at(&bytes, 18)?;
        if !matches!(encoding, 2..=4)
            || bytes[5] != BLOCK_BYTES as u8
            || bytes[6] != 4
            || !matches!(channels, 1 | 2)
            || rate == 0
            || count == 0
            || !matches!(version, 0x0300 | 0x0400 | 0x0500)
            || start < HEADER_BYTES + SIGNATURE.len()
            || start > bytes.len()
            || bytes.get(start - SIGNATURE.len()..start) != Some(SIGNATURE)
        {
            return Err("Unsupported or invalid ADX header".into());
        }
        // Required bytes = header + ceil(sample count / 32) * 18 * channel count.
        let required = count
            .div_ceil(SAMPLES_PER_BLOCK)
            .checked_mul(BLOCK_BYTES * channels)
            .and_then(|size| start.checked_add(size))
            .ok_or("Truncated ADX samples")?;
        if required > bytes.len() {
            return Err("Truncated ADX samples".into());
        }
        let coefficients = filter(u16_at(&bytes, 16)?, rate)?;
        let initial_history = initial_history(&bytes, start, channels, version)?;
        Ok(Self {
            bytes,
            start,
            encoding,
            channels,
            rate,
            count,
            version,
            coefficients,
            history: initial_history.clone(),
            initial_history,
            position: 0,
            at: start,
        })
    }

    pub fn sample_rate(&self) -> u32 {
        self.rate
    }
    pub fn channel_count(&self) -> usize {
        self.channels
    }
    pub fn finished(&self) -> bool {
        self.position >= self.count
    }

    pub fn reset(&mut self) {
        self.position = 0;
        self.at = self.start;
        self.history.clone_from(&self.initial_history);
    }

    pub fn next_pcm(&mut self) -> Result<Vec<f32>, String> {
        if self.finished() {
            return Ok(Vec::new());
        }
        let length = SAMPLES_PER_BLOCK.min(self.count - self.position);
        let mut output = vec![0.0; length * OUTPUT_CHANNELS];
        for channel in 0..self.channels {
            let at = self.at + channel * BLOCK_BYTES;
            let header = u16_at(&self.bytes, at)?;
            let (scale, (c1, c2)) = self.block_parameters(header)?;
            let (mut h1, mut h2) = self.history[channel];
            for i in 0..length {
                let packed = self.bytes[at + 2 + i / 2];
                let nibble = if i.is_multiple_of(2) {
                    packed >> 4
                } else {
                    packed & 15
                };
                let signed = if nibble >= 8 {
                    i32::from(nibble) - 16
                } else {
                    i32::from(nibble)
                };
                // ADX v3 floors prediction terms separately; v4/v5 floor their sum.
                let prediction = if self.version == 0x0300 {
                    (c1 * h1 / PREDICTION_SCALE).floor() + (c2 * h2 / PREDICTION_SCALE).floor()
                } else {
                    ((c1 * h1 + c2 * h2) / PREDICTION_SCALE).floor()
                };
                // PCM16 = clamp(signed nibble * scale + prediction); output = PCM16 / 32768.
                let value = (f64::from(signed) * scale + prediction).clamp(PCM_MIN, PCM_MAX);
                h2 = h1;
                h1 = value;
                output[i * OUTPUT_CHANNELS + channel] = (value / PCM_SCALE) as f32;
                if self.channels == 1 {
                    output[i * OUTPUT_CHANNELS + 1] = output[i * OUTPUT_CHANNELS];
                }
            }
            self.history[channel] = (h1, h2);
        }
        self.at += BLOCK_BYTES * self.channels;
        self.position += length;
        Ok(output)
    }

    fn block_parameters(&self, header: u16) -> Result<(f64, (f64, f64)), String> {
        match self.encoding {
            2 => {
                let filter = FIXED_FILTERS
                    .get(usize::from(header >> 13))
                    .ok_or("Invalid ADX predictor")?;
                Ok((f64::from((header & 8191) + 1), *filter))
            }
            4 if header > 12 => Err("Invalid ADX exponent".into()),
            4 => Ok((f64::from(1u32 << (12 - header)), self.coefficients)),
            _ if header > 32767 && header != 0x8001 => Err("Encrypted ADX is unsupported".into()),
            _ => Ok((
                if header == 0x8001 {
                    0.0
                } else {
                    f64::from(header) + 1.0
                },
                self.coefficients,
            )),
        }
    }
}

fn filter(cutoff: u16, rate: u32) -> Result<(f64, f64), String> {
    // c=(sqrt(2)-cos(2*pi*cutoff/rate)-sqrt((a+d)*(a-d)))/d, d=sqrt(2)-1.
    let z = (2.0 * std::f64::consts::PI * f64::from(cutoff) / f64::from(rate)).cos();
    let a = std::f64::consts::SQRT_2 - z;
    let d = std::f64::consts::SQRT_2 - 1.0;
    let c = (a - ((a + d) * (a - d)).sqrt()) / d;
    let coefficients = ((c * 8192.0).trunc(), (-c * c * PREDICTION_SCALE).trunc());
    if !coefficients.0.is_finite() || !coefficients.1.is_finite() {
        return Err("Invalid ADX filter".into());
    }
    Ok(coefficients)
}

fn initial_history(
    bytes: &[u8],
    start: usize,
    channels: usize,
    version: u16,
) -> Result<Vec<(f64, f64)>, String> {
    if version != 0x0400 {
        return Ok(vec![(0.0, 0.0); channels]);
    }
    if start < HISTORY_OFFSET + 8usize.max(4 * channels) + SIGNATURE.len() {
        return Err("Missing ADX histories".into());
    }
    (0..channels)
        .map(|channel| {
            let at = HISTORY_OFFSET + channel * 4;
            Ok((
                f64::from(u16_at(bytes, at)? as i16),
                f64::from(u16_at(bytes, at + 2)? as i16),
            ))
        })
        .collect()
}
