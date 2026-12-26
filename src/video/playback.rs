use serde_json::{Value, json};

const MAX_DISPLAY_FRAMES: usize = 8;

fn number(value: &Value) -> Result<f64, &'static str> {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or("Invalid video timing")
}

fn elapsed_microseconds(now: &Value, origin: &Value) -> Result<f64, &'static str> {
    // Elapsed media microseconds = (clock seconds - origin seconds) * 1,000,000.
    Ok((number(now)? - number(origin)?) * 1_000_000.0)
}

#[cfg(target_arch = "wasm32")]
#[derive(Default)]
pub(crate) struct FrameQueue(Vec<f64>);

#[cfg(target_arch = "wasm32")]
impl FrameQueue {
    pub(crate) fn enqueue(&mut self, timestamp: &Value) -> Result<usize, &'static str> {
        if self.0.len() >= MAX_DISPLAY_FRAMES {
            return Err("USM display queue overflow");
        }
        let timestamp = number(timestamp)?;
        let index = self.0.partition_point(|queued| *queued <= timestamp);
        self.0.insert(index, timestamp);
        Ok(index)
    }

    pub(crate) fn pop_ready(&mut self, clock: &Value) -> Result<bool, &'static str> {
        let elapsed = elapsed_microseconds(&clock[0], &clock[1])?;
        if self
            .0
            .first()
            .is_some_and(|timestamp| *timestamp <= elapsed)
        {
            self.0.remove(0);
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "rate" => {
            let numerator = number(&a[0]["framerate_n"])?;
            let denominator = number(&a[0]["framerate_d"])?;
            if numerator <= 0.0 || denominator <= 0.0 {
                return Err("Invalid video frame rate");
            }
            // Frame rate = metadata numerator / denominator.
            Ok(json!(numerator / denominator))
        }
        "timestamp" => {
            let index = number(&a[0])?;
            let rate = number(&a[1])?;
            if index < 0.0 || rate <= 0.0 {
                return Err("Invalid video timing");
            }
            // Packet timestamp in microseconds = round(frame index * 1,000,000 / frame rate).
            Ok(json!((index * 1_000_000.0 / rate).round()))
        }
        "ready" => {
            let elapsed = elapsed_microseconds(&a[0], &a[1])?;
            Ok(json!(number(&a[2])? <= elapsed))
        }
        "audioCodec" => match a[0].as_u64() {
            Some(2) => Ok(json!("adx")),
            Some(4) => Ok(json!("hca")),
            _ => Err("Unsupported USM audio codec"),
        },
        "audioMetadata" => {
            if a[0] != a[2] || a[1] != a[3] {
                return Err("USM audio metadata disagrees with decoded header");
            }
            Ok(Value::Null)
        }
        "keys" => {
            if !a[0].is_null() && !a[0].is_string() {
                return Err("Invalid trusted USM key candidates");
            }
            if !a[1].is_null() && !a[1].is_array() {
                return Err("Invalid trusted USM key candidates");
            }
            let candidates = if a[0].as_str().is_some_and(|s| !s.is_empty()) {
                vec![a[0].clone()]
            } else {
                let mut keys = vec![Value::Null];
                keys.extend(a[1].as_array().into_iter().flatten().cloned());
                keys
            };
            if candidates
                .iter()
                .any(|key| !key.is_null() && !key.as_str().is_some_and(super::mask::valid_key_hex))
            {
                return Err("Invalid trusted USM key candidates");
            }
            Ok(json!(candidates))
        }
        "enqueue" => {
            let frames = a[0].as_array().ok_or("Invalid video queue")?;
            if frames.len() >= MAX_DISPLAY_FRAMES {
                return Err("USM display queue overflow");
            }
            let timestamp = number(&a[1])?;
            Ok(json!(
                frames
                    .iter()
                    .position(|f| f.as_f64().is_some_and(|t| t > timestamp))
                    .unwrap_or(frames.len())
            ))
        }
        _ => Err("Unknown video playback operation"),
    }
}
