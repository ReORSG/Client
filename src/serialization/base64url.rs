pub fn encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::new();
    let mut bits = 0;
    let mut acc = 0u32;
    for byte in bytes {
        // Each input byte contributes eight bits; emit six-bit base64url symbols without padding.
        acc = (acc << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            text.push(ALPHABET[((acc >> bits) & 63) as usize] as char);
        }
        acc &= (1 << bits) - 1;
    }
    if bits > 0 {
        text.push(ALPHABET[(acc << (6 - bits)) as usize] as char);
    }
    text
}
