use reorsg_client::audio::pcm::{Clock, channels, collect};

#[test]
fn stereo_channels_and_bounded_lookahead_preserve_samples() {
    assert_eq!(
        channels(&[1.0, 2.0, 3.0, 4.0], 22050.0).unwrap(),
        [vec![1.0, 3.0], vec![2.0, 4.0]]
    );
    assert!(channels(&[1.0], 22050.0).is_err());
    assert!(channels(&[f32::NAN, 0.0], 22050.0).is_err());
    let mut count = 0;
    let pcm = collect::<()>(10, || {
        count += 1;
        Ok(Some(vec![count as f32; 4]))
    })
    .unwrap();
    assert_eq!(count, 3);
    assert_eq!(pcm.len(), 12);
}
#[test]
fn audio_clock_refills_below_threshold_and_recovers_from_underrun() {
    let mut clock = Clock::new(1.0).unwrap();
    assert!(clock.refill(1.0));
    assert_eq!(clock.schedule(1.0, 11025, 22050.0).unwrap(), 1.0);
    assert!(!clock.refill(1.25));
    assert!(clock.refill(1.251));
    assert_eq!(clock.schedule(2.0, 11025, 22050.0).unwrap(), 2.0);
    assert_eq!(clock.started(), Some(1.0));
}
