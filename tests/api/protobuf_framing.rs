use reorsg_client::api::framing::FrameDecoder;

#[test]
fn every_chunk_boundary_preserves_zero_and_multi_byte_frames() {
    let mut bytes = vec![0, 130, 1];
    bytes.extend(0..130);
    bytes.extend([2, 7, 8]);
    for split in 0..=bytes.len() {
        let mut decoder = FrameDecoder::new(130.0).unwrap();
        let mut frames = Vec::new();
        for chunk in [&bytes[..split], &bytes[split..]] {
            decoder.set_chunk(chunk.to_vec()).unwrap();
            while let Some(frame) = decoder.next_frame().unwrap() {
                frames.push(frame);
            }
        }
        decoder.finish().unwrap();
        assert_eq!(frames, vec![vec![], (0..130).collect(), vec![7, 8]]);
    }
}

#[test]
fn malformed_prefix_budget_and_truncation_are_distinct() {
    for (bytes, error) in [
        (vec![0x80, 0], "noncanonical_protobuf_length"),
        (vec![11], "stream_memory_budget_exceeded"),
    ] {
        let mut decoder = FrameDecoder::new(10.0).unwrap();
        decoder.set_chunk(bytes).unwrap();
        assert_eq!(decoder.next_frame(), Err(error));
    }
    let mut decoder = FrameDecoder::new(10.0).unwrap();
    decoder.set_chunk(vec![2, 1]).unwrap();
    assert_eq!(decoder.next_frame().unwrap(), None);
    assert_eq!(decoder.finish(), Err("truncated_protobuf_stream"));
    let mut decoder = FrameDecoder::new(10.0).unwrap();
    decoder.set_chunk(vec![0x80; 10]).unwrap();
    assert_eq!(decoder.next_frame(), Err("invalid_protobuf_length"));
    assert!(FrameDecoder::new(0.0).is_err());
    assert!(FrameDecoder::new(f64::NAN).is_err());
}
