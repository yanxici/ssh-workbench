pub(super) const ZPAD: u8 = b'*';
pub(super) const ZDLE: u8 = 0x18;

pub(crate) fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub(crate) fn crc16_xmodem(data: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &byte in data {
        crc ^= u16::from(byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// 生成一个 ZHEX 头（ZPAD ZPAD ZDLE 'B' + 十六进制 payload + CR LF）。
///
/// 只用于在本地把「接收端已收到末尾数据」这一事实推进给 sender；
/// 不会直接写到 to_server，因此不会伪造线上的 ZACK。
pub(super) fn encode_hex_header(frame: u8, count: u32) -> Vec<u8> {
    let mut payload = [0u8; 5];
    payload[0] = frame;
    payload[1..].copy_from_slice(&count.to_le_bytes());
    let crc = crc16_xmodem(&payload).to_be_bytes();
    let mut out = vec![ZPAD, ZPAD, ZDLE, b'B'];
    for byte in payload.iter().chain(crc.iter()) {
        out.push(hex_char(byte >> 4));
        out.push(hex_char(byte & 0x0f));
    }
    out.extend_from_slice(b"\r\n");
    out
}

pub(crate) fn hex_char(value: u8) -> u8 {
    match value {
        0..=9 => b'0' + value,
        _ => b'a' + (value - 10),
    }
}

pub(crate) fn decode_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(text) => text.to_string(),
        Err(_) => {
            let (text, _, _) = encoding_rs::GB18030.decode(raw);
            text.into_owned()
        }
    }
}
