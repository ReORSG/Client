use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn video_playback(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid video playback arguments")
            .and_then(|args| crate::video::playback::dispatch(method, &args)),
    )
}

#[wasm_bindgen]
#[derive(Default)]
pub struct VideoFrameQueueCore(crate::video::playback::FrameQueue);

#[wasm_bindgen]
impl VideoFrameQueueCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enqueue(&mut self, timestamp: &str) -> Result<usize, JsValue> {
        let value = serde_json::from_str(timestamp)
            .map_err(|_| js_sys::Error::new("Invalid video timing"))?;
        self.0
            .enqueue(&value)
            .map_err(|error| js_sys::Error::new(error).into())
    }

    pub fn pop_ready(&mut self, clock: &str) -> Result<bool, JsValue> {
        let clock =
            serde_json::from_str(clock).map_err(|_| js_sys::Error::new("Invalid video timing"))?;
        self.0
            .pop_ready(&clock)
            .map_err(|error| js_sys::Error::new(error).into())
    }
}

#[wasm_bindgen]
pub fn vp9_frames(data: &[u8], index: f64, rate: f64) -> String {
    crate::serialization::value::response(crate::video::codec::vp9_frames(data, index, rate))
}

#[wasm_bindgen]
pub fn h264_packet(data: &[u8]) -> String {
    crate::serialization::value::response(crate::video::codec::h264_packet(data))
}

#[wasm_bindgen]
pub fn unmask_video(data: Vec<u8>, key: &str) -> Result<Vec<u8>, JsValue> {
    crate::video::mask::unmask_owned(data, key).map_err(JsValue::from_str)
}

#[wasm_bindgen]
pub fn inspect_masked_video_packet(
    data: Vec<u8>,
    key: &str,
    codec: u8,
    index: f64,
    rate: f64,
) -> Result<js_sys::Array, JsValue> {
    let data = crate::video::mask::unmask_owned(data, key).map_err(JsValue::from_str)?;
    let info = if codec == 9 {
        crate::video::codec::vp9_frames(&data, index, rate)
    } else {
        crate::video::codec::h264_packet(&data)
    }
    .map_err(JsValue::from_str)?;
    let result = js_sys::Array::new();
    result.push(js_sys::Uint8Array::from(data.as_slice()).as_ref());
    result.push(&JsValue::from_str(&info.to_string()));
    Ok(result)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct UsmDemuxCore(crate::video::demux::Demux);

#[wasm_bindgen]
impl UsmDemuxCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn header(&mut self, data: &[u8], total: f64) -> String {
        let result = file_size(total).and_then(|total| self.0.header(data, total));
        crate::serialization::value::response(result)
    }
    pub fn metadata(&mut self, data: &[u8]) -> String {
        crate::serialization::value::response(
            self.0.metadata(data).map(|()| serde_json::Value::Null),
        )
    }
    pub fn finish(&self, total: f64) -> String {
        crate::serialization::value::response(
            file_size(total).and_then(|total| self.0.finish(total)),
        )
    }
}

fn file_size(total: f64) -> Result<u64, &'static str> {
    if !total.is_finite()
        || !(32.0..=9_007_199_254_740_991.0).contains(&total)
        || total.fract() != 0.0
    {
        return Err("Invalid USM input");
    }
    Ok(total as u64)
}

#[wasm_bindgen]
pub fn usm_utf_table(data: &[u8]) -> String {
    crate::serialization::value::response(crate::video::utf::parse(data))
}
