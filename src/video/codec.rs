use serde_json::{Value, json};

fn u32le(data: &[u8], at: usize) -> Result<u32, &'static str> {
    let bytes = data.get(at..at + 4).ok_or("Truncated IVF frames")?;
    Ok(u32::from_le_bytes(
        bytes.try_into().map_err(|_| "Truncated IVF frames")?,
    ))
}

fn vp9_key(data: &[u8]) -> Result<bool, &'static str> {
    if data.is_empty() {
        return Err("Empty VP9 frame");
    }
    let mut bit = 0;
    let mut read = || {
        let byte = data.get(bit / 8).ok_or("Truncated VP9 frame")?;
        let value = (byte >> (7 - (bit % 8))) & 1;
        bit += 1;
        Ok::<u8, &'static str>(value)
    };
    if (read()? << 1) | read()? != 2 {
        return Err("Invalid VP9 frame marker");
    }
    let profile = read()? | (read()? << 1);
    if profile == 3 {
        read()?;
    }
    if read()? != 0 {
        return Ok(false);
    }
    Ok(read()? == 0)
}

fn vp9_frame(data: &[u8], start: usize, end: usize, timestamp: f64) -> Result<Value, &'static str> {
    let kind = if vp9_key(&data[start..end])? {
        "key"
    } else {
        "delta"
    };
    Ok(json!({"start":start,"end":end,"timestamp":timestamp,"type":kind}))
}

pub fn vp9_frames(data: &[u8], index: f64, rate: f64) -> Result<Value, &'static str> {
    if !rate.is_finite() || rate <= 0.0 || !index.is_finite() || index < 0.0 {
        return Err("Invalid VP9 frame rate or index");
    }
    let mut at = 0;
    let mut scale = rate;
    if data.starts_with(b"DKIF") {
        if data.len() < 32 || data[4..8] != [0, 0, 32, 0] || &data[8..12] != b"VP90" {
            return Err("Invalid VP9 IVF header");
        }
        let numerator = u32le(data, 16)?;
        let denominator = u32le(data, 20)?;
        if numerator == 0 || denominator == 0 {
            return Err("Invalid IVF frame rate");
        }
        // IVF clock frequency = numerator / denominator.
        scale = f64::from(numerator) / f64::from(denominator);
        at = 32;
    }
    let mut cursor = at;
    let mut records = Vec::new();
    while data.len().saturating_sub(cursor) >= 12 {
        let length = u32le(data, cursor)? as usize;
        let start = cursor + 12;
        if length == 0 || length > data.len() - start {
            break;
        }
        let ticks = u64::from_le_bytes(
            data[cursor + 4..cursor + 12]
                .try_into()
                .map_err(|_| "Truncated IVF frames")?,
        );
        if ticks > crate::serialization::value::MAX_SAFE_INTEGER {
            break;
        }
        // WebCodecs timestamp = round(IVF ticks * microseconds per second / clock frequency).
        records.push((
            start,
            start + length,
            (ticks as f64 * 1_000_000.0 / scale).round(),
        ));
        cursor = start + length;
    }
    if records.is_empty() || cursor != data.len() {
        if at != 0 {
            return Err("Truncated IVF frames");
        }
        // Raw packet timestamp = round(frame index * microseconds per second / frame rate).
        let timestamp = (index * 1_000_000.0 / rate).round();
        return Ok(Value::Array(vec![vp9_frame(
            data,
            0,
            data.len(),
            timestamp,
        )?]));
    }
    records
        .into_iter()
        .map(|(start, end, timestamp)| vp9_frame(data, start, end, timestamp))
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

pub fn h264_packet(data: &[u8]) -> Result<Value, &'static str> {
    let mut found_unit = false;
    let mut key = false;
    let mut pps = false;
    let mut sps = None;
    let mut inspect_unit = |start: usize, end: usize| {
        found_unit = true;
        let unit = &data[start..end];
        match unit.first().map(|byte| byte & 31) {
            Some(5) => key = true,
            Some(7) if sps.is_none() => sps = Some(unit),
            Some(8) => pps = true,
            _ => {}
        }
    };
    let mut start = None;
    let mut i = 0;
    while i + 3 < data.len() {
        if data[i] == 0
            && data[i + 1] == 0
            && (data[i + 2] == 1 || (data[i + 2] == 0 && data[i + 3] == 1))
        {
            let prefix = if data[i + 2] == 1 { 3 } else { 4 };
            if let Some(start) = start {
                inspect_unit(start, i);
            }
            start = Some(i + prefix);
            i += prefix;
        } else {
            i += 1;
        }
    }
    if let Some(start) = start
        && start < data.len()
    {
        inspect_unit(start, data.len());
    }
    if !found_unit {
        return Err("H264 Annex B NAL units missing");
    }
    if sps.is_some_and(|s| s.len() < 4) {
        return Err("Truncated H264 SPS");
    }
    Ok(json!({"key":key,"pps":pps,
        "codec":sps.map(|s|format!("avc1.{:02x}{:02x}{:02x}",s[1],s[2],s[3]))}))
}
