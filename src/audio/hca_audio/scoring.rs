use cridecoder::hca::{ClHca, HcaInfo};

const MAX_PROBE_FRAMES: usize = 10;
const MAX_BLANK_FRAMES: usize = 1200;
const MAX_FRAME_SCORE: i32 = 600;
const SCORE_SCALE: i32 = 10;
const MAX_TOTAL_SCORE: i32 = MAX_PROBE_FRAMES as i32 * 50 * SCORE_SCALE;

fn combined_key(key: u64, subkey: u16) -> u64 {
    // CRI key = base * ((subkey << 16) | ((u16)~subkey + 2)), modulo 2^64.
    if subkey == 0 {
        key
    } else {
        key.wrapping_mul(((subkey as u64) << 16) | ((!subkey as u64) + 2))
    }
}
pub(super) fn score(
    handle: &mut ClHca,
    bytes: &[u8],
    info: &HcaInfo,
    key: u64,
    subkey: u16,
    start: &mut usize,
) -> i32 {
    handle.set_key(combined_key(key, subkey));
    let mut offset = if *start == 0 {
        info.header_size as usize
    } else {
        *start
    };
    let (mut tested, mut current, mut blanks, mut total) = (0, 0, 0, 0);
    while tested < MAX_PROBE_FRAMES && current < info.block_count {
        let Some(end) = offset.checked_add(info.block_size as usize) else {
            break;
        };
        let Some(block) = bytes.get(offset..end) else {
            break;
        };
        let value = handle.test_block(&mut block.to_vec());
        if *start == 0 && value != 0 {
            *start = offset;
        }
        offset = end;
        if !(0..=MAX_FRAME_SCORE).contains(&value) {
            total = -1;
            break;
        }
        current += 1;
        if value == 0 && blanks < MAX_BLANK_FRAMES {
            blanks += 1;
            continue;
        }
        tested += 1;
        // Perfect frames score 1, interior blanks score 30, all other scores are multiplied by 10.
        total += match value {
            1 => 1,
            0 => 3 * SCORE_SCALE,
            _ => value * SCORE_SCALE,
        };
        if total > MAX_TOTAL_SCORE {
            break;
        }
    }
    if tested > 3 && total > 0 && total <= tested as i32 {
        total = 1;
    }
    handle.decode_reset();
    total
}
