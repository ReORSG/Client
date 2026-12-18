pub(super) const MIN_MASKED_PACKET_BYTES: usize = 0x240;

pub(super) fn valid_key_hex(key: &str) -> bool {
    key.len() == 16 && key.bytes().all(|byte| byte.is_ascii_hexdigit())
}

// CRI mask derivation follows cridecoder 0.3.6 (MIT); see third-party-licenses.txt.
pub fn unmask(packet: &[u8], key_hex: &str) -> Result<Vec<u8>, &'static str> {
    let key = parse_key(key_hex)?;
    let mut data = packet.to_vec();
    apply_mask(&mut data, key);
    Ok(data)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn unmask_owned(mut packet: Vec<u8>, key_hex: &str) -> Result<Vec<u8>, &'static str> {
    apply_mask(&mut packet, parse_key(key_hex)?);
    Ok(packet)
}

fn parse_key(key_hex: &str) -> Result<u64, &'static str> {
    if !valid_key_hex(key_hex) {
        return Err("Invalid USM key representation");
    }
    u64::from_str_radix(key_hex, 16).map_err(|_| "Invalid USM key representation")
}

fn apply_mask(data: &mut [u8], key: u64) {
    if data.len() < MIN_MASKED_PACKET_BYTES {
        return;
    }
    let low = (key & 0xffffffff) as i64;
    let high = (key >> 32) as i64;
    let mut t = [0i64; 32];
    // Mask arithmetic is modulo 256; signed intermediates preserve subtraction before truncation.
    t[0] = (low) & 255;
    t[1] = (low >> 8) & 255;
    t[2] = (low >> 16) & 255;
    t[3] = ((low >> 24) - 0x34) & 255;
    t[4] = ((high & 15) + 0xf9) & 255;
    t[5] = ((high >> 8) ^ 0x13) & 255;
    t[6] = ((high >> 16) + 0x61) & 255;
    t[7] = (t[0] ^ 255) & 255;
    t[8] = (t[2] + t[1]) & 255;
    t[9] = (t[1] - t[7]) & 255;
    t[10] = (t[2] ^ 255) & 255;
    t[11] = (t[1] ^ 255) & 255;
    t[12] = (t[11] + t[9]) & 255;
    t[13] = (t[8] - t[3]) & 255;
    t[14] = (t[13] ^ 255) & 255;
    t[15] = (t[10] - t[11]) & 255;
    t[16] = (t[8] - t[15]) & 255;
    t[17] = (t[16] ^ t[7]) & 255;
    t[18] = (t[15] ^ 255) & 255;
    t[19] = (t[3] ^ 0x10) & 255;
    t[20] = (t[4] - 0x32) & 255;
    t[21] = (t[5] + 0xed) & 255;
    t[22] = (t[6] ^ 0xf3) & 255;
    t[23] = (t[19] - t[15]) & 255;
    t[24] = (t[21] + t[7]) & 255;
    t[25] = (0x21 - t[19]) & 255;
    t[26] = (t[20] ^ t[23]) & 255;
    t[27] = (t[22] + t[22]) & 255;
    t[28] = (t[23] + 0x44) & 255;
    t[29] = (t[3] + t[4]) & 255;
    t[30] = (t[5] - t[22]) & 255;
    t[31] = (t[29] ^ t[19]) & 255;

    let inverse = t.map(|n| (n as u8) ^ 255);
    let mut mask = inverse;
    for (i, byte) in data.iter_mut().enumerate().skip(0x140) {
        let lane = (i - 0x140) & 31;
        *byte ^= mask[lane];
        mask[lane] = *byte ^ inverse[lane];
    }
    for i in 0..256 {
        let lane = i & 31;
        t[lane] ^= i64::from(data[0x140 + i]);
        data[0x40 + i] ^= t[lane] as u8;
    }
}
