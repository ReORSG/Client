use reorsg_client::audio::adx::AdxDecoder;

fn fixture(channels: u8, count: u32) -> Vec<u8> {
    let start = 38usize;
    let mut bytes = vec![0; start + 18 * usize::from(channels)];
    bytes[0..2].copy_from_slice(&0x8000u16.to_be_bytes());
    bytes[2..4].copy_from_slice(&((start - 4) as u16).to_be_bytes());
    bytes[4..8].copy_from_slice(&[2, 18, 4, channels]);
    bytes[8..12].copy_from_slice(&22050u32.to_be_bytes());
    bytes[12..16].copy_from_slice(&count.to_be_bytes());
    bytes[18..20].copy_from_slice(&0x0300u16.to_be_bytes());
    bytes[start - 6..start].copy_from_slice(b"(c)CRI");
    bytes[start + 1] = 1;
    bytes[start + 2..start + 4].copy_from_slice(&[0x17, 0x8f]);
    if channels == 2 {
        bytes[start + 19] = 2;
        bytes[start + 20..start + 22].copy_from_slice(&[0x24, 0xe9]);
    }
    bytes
}

#[test]
fn signed_nibbles_partial_block_stereo_and_reset() {
    let mut decoder = AdxDecoder::new(fixture(2, 4)).unwrap();
    assert_eq!(decoder.sample_rate(), 22050);
    assert_eq!(decoder.channel_count(), 2);
    // Filter 0 has no prediction: left nibble*2, right nibble*3, interleaved /32768.
    let expected: Vec<_> = [2.0, 6.0, 14.0, 12.0, -16.0, -6.0, -2.0, -21.0]
        .into_iter()
        .map(|sample| sample / 32768.0)
        .collect();
    assert_eq!(decoder.next_pcm().unwrap(), expected);
    assert!(decoder.finished());
    assert!(decoder.next_pcm().unwrap().is_empty());
    decoder.reset();
    assert!(!decoder.finished());
    assert_eq!(decoder.next_pcm().unwrap(), expected);
}

#[test]
fn mono_duplicates_channels_and_rejects_truncation() {
    let bytes = fixture(1, 4);
    let mut decoder = AdxDecoder::new(bytes.clone()).unwrap();
    let expected: Vec<_> = [2.0, 2.0, 14.0, 14.0, -16.0, -16.0, -2.0, -2.0]
        .into_iter()
        .map(|sample| sample / 32768.0)
        .collect();
    assert_eq!(decoder.next_pcm().unwrap(), expected);
    assert!(AdxDecoder::new(bytes[..bytes.len() - 1].to_vec()).is_err());
    let mut invalid = bytes;
    invalid[38] = 0x80;
    assert!(AdxDecoder::new(invalid).unwrap().next_pcm().is_err());
}
