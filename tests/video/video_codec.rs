use reorsg_client::video::{
    codec::{h264_packet, vp9_frames},
    mask::unmask,
};
use serde_json::json;

#[test]
fn raw_vp9_and_annex_b_headers_keep_frame_classification() {
    let frames = vp9_frames(&[0x80], 3.0, 60.0).unwrap();
    assert_eq!(frames[0]["type"], "key");
    assert_eq!(frames[0]["timestamp"], json!(50000.0));
    assert_eq!(vp9_frames(&[0x86], 0.0, 60.0).unwrap()[0]["type"], "delta");
    assert!(vp9_frames(&[0], 0.0, 60.0).is_err());
    assert!(vp9_frames(b"DKIF", 0.0, 60.0).is_err());
    let packet = [
        0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 0, 0, 1, 0x68, 1, 0, 0, 1, 0x65, 1,
    ];
    assert_eq!(
        h264_packet(&packet).unwrap(),
        json!({"key":true,"pps":true,"codec":"avc1.64001f"})
    );
    assert!(h264_packet(&[0, 0, 1, 0x67]).is_err());
}

#[test]
fn mask_validates_keys_even_when_packet_is_unchanged() {
    assert_eq!(
        unmask(&[1, 2, 3], "0123456789abcdef").unwrap(),
        vec![1, 2, 3]
    );
    assert!(unmask(&[], "invalid").is_err());
    let packet = vec![0; 0x260];
    let decoded = unmask(&packet, "0123456789abcdef").unwrap();
    assert_eq!(&decoded[..0x40], &packet[..0x40]);
    assert_ne!(&decoded[0x140..], &packet[0x140..]);
}
