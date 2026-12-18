use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn valid_protobuf_frame_budget(maximum: &JsValue) -> bool {
    maximum
        .as_f64()
        .is_some_and(crate::serialization::value::is_positive_safe_integer)
}

#[wasm_bindgen]
pub struct ProtobufFrameDecoder(crate::api::framing::FrameDecoder);

#[wasm_bindgen]
impl ProtobufFrameDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(maximum: JsValue) -> Result<Self, JsValue> {
        let maximum = maximum
            .as_f64()
            .ok_or_else(|| JsValue::from_str("invalid_stream_configuration"))?;
        crate::api::framing::FrameDecoder::new(maximum)
            .map(Self)
            .map_err(JsValue::from_str)
    }
    pub fn set_chunk(&mut self, chunk: Vec<u8>) -> Result<(), JsValue> {
        self.0.set_chunk(chunk).map_err(JsValue::from_str)
    }
    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>, JsValue> {
        self.0.next_frame().map_err(JsValue::from_str)
    }
    pub fn finish(&self) -> Result<(), JsValue> {
        self.0.finish().map_err(JsValue::from_str)
    }
}
