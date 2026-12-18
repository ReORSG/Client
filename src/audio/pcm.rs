pub fn collect<E>(
    rate: u32,
    next: impl FnMut() -> Result<Option<Vec<f32>>, E>,
) -> Result<Vec<f32>, E> {
    let mut pcm = Vec::new();
    visit_blocks(rate, next, |block| pcm.extend(block))?;
    Ok(pcm)
}

pub fn probe<E: From<&'static str>>(
    rate: u32,
    next: impl FnMut() -> Result<Option<Vec<f32>>, E>,
) -> Result<(), E> {
    let mut finite = true;
    // Read the same blocks as playback so a later decode failure retains priority.
    let samples = visit_blocks(rate, next, |block| {
        finite &= block.iter().all(|sample| sample.is_finite());
    })?;
    validate_format(samples, f64::from(rate))?;
    if !finite {
        return Err(INVALID_PCM.into());
    }
    Ok(())
}

fn visit_blocks<E>(
    rate: u32,
    mut next: impl FnMut() -> Result<Option<Vec<f32>>, E>,
    mut visit: impl FnMut(Vec<f32>),
) -> Result<usize, E> {
    // Stereo look-ahead = ceil(sample rate * 0.5 seconds) * two channels, rounded up to a codec frame.
    let wanted = (rate as usize).div_ceil(2) * 2;
    let mut samples = 0;
    while samples < wanted {
        let Some(block) = next()? else {
            break;
        };
        samples += block.len();
        visit(block);
    }
    Ok(samples)
}
const INVALID_PCM: &str = "Invalid worker PCM";

fn validate_format(samples: usize, rate: f64) -> Result<(), &'static str> {
    if !samples.is_multiple_of(2) || !rate.is_finite() || rate <= 0.0 || rate.fract() != 0.0 {
        return Err(INVALID_PCM);
    }
    Ok(())
}

pub fn validate(pcm: &[f32], rate: f64) -> Result<(), &'static str> {
    validate_format(pcm.len(), rate)?;
    if pcm.iter().any(|v| !v.is_finite()) {
        return Err(INVALID_PCM);
    }
    Ok(())
}
pub fn channels(pcm: &[f32], rate: f64) -> Result<[Vec<f32>; 2], &'static str> {
    validate_format(pcm.len(), rate)?;
    let mut channels = [
        Vec::with_capacity(pcm.len() / 2),
        Vec::with_capacity(pcm.len() / 2),
    ];
    // Interleaved stereo index = frame * 2 + channel.
    for [left, right] in pcm.as_chunks::<2>().0 {
        if !left.is_finite() || !right.is_finite() {
            return Err(INVALID_PCM);
        }
        channels[0].push(*left);
        channels[1].push(*right);
    }
    Ok(channels)
}
pub struct Clock {
    next: f64,
    started: Option<f64>,
}
impl Clock {
    pub fn new(now: f64) -> Result<Self, &'static str> {
        if !now.is_finite() {
            return Err("Invalid audio clock");
        }
        Ok(Self {
            next: now,
            started: None,
        })
    }
    pub fn refill(&self, now: f64) -> bool {
        self.next - now < 0.25
    }
    pub fn schedule(&mut self, now: f64, frames: u32, rate: f64) -> Result<f64, &'static str> {
        if !now.is_finite() || !rate.is_finite() || rate <= 0.0 {
            return Err("Invalid audio clock");
        }
        let start = self.next.max(now);
        self.started.get_or_insert(start);
        // Buffer duration in seconds = stereo frame count / sample rate.
        self.next = start + f64::from(frames) / rate;
        Ok(start)
    }
    pub fn started(&self) -> Option<f64> {
        self.started
    }
}
