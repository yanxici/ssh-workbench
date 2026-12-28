//! TFTP 协议包的纯函数。

pub const OP_RRQ: u16 = 1;
pub const OP_WRQ: u16 = 2;
pub const OP_DATA: u16 = 3;
pub const OP_ACK: u16 = 4;
pub const OP_ERROR: u16 = 5;
pub const OP_OACK: u16 = 6;

pub const DEFAULT_BLOCK_SIZE: u16 = 512;
pub const MAX_BLOCK_SIZE: u16 = 1468;
pub const MIN_BLOCK_SIZE: u16 = 8;

pub const DEFAULT_WINDOW_SIZE: u16 = 1;
pub const MIN_WINDOW_SIZE: u16 = 1;
pub const MAX_WINDOW_SIZE: u16 = 16;

pub struct Rrq {
    pub filename: String,
    pub mode: String,
    pub options: Vec<(String, String)>,
}

fn latin1_encode(text: &str) -> Vec<u8> {
    // Node 的 Buffer latin1 编码保留低 8 位。现场 Rommon / U-Boot 依赖
    // 现有 TFTP 的逐字节语义，所以这里不能改成 UTF-8。
    text.chars().map(|ch| (ch as u32 & 0xff) as u8).collect()
}

fn latin1_decode(bytes: &[u8]) -> String {
    bytes.iter().map(|&byte| byte as char).collect()
}

pub fn parse_rrq(payload: &[u8]) -> Option<Rrq> {
    let text = latin1_decode(payload);
    let mut parts = text.split('\0');
    let filename = parts.next()?.to_string();
    let mode = parts.next()?.to_lowercase();
    if parts.clone().next().is_none() || filename.is_empty() {
        return None;
    }
    let rest: Vec<&str> = parts.collect();
    let mut options = Vec::new();
    let mut idx = 0usize;
    while idx + 1 < rest.len() {
        let key = rest[idx].to_lowercase();
        if !key.is_empty() {
            options.push((key, rest[idx + 1].to_string()));
        }
        idx += 2;
    }
    Some(Rrq { filename, mode, options })
}

/// 与 JS 侧 `Number.parseInt(raw, 10)` 逐位对齐：跳过前导空白，可选正负号，
/// 读到第一个非数字字符为止；没有任何数字才算解析失败。
///
/// 不能直接用 `str::parse::<u32>()`：那是「整串必须都是数字」，于是 `"4.9"`、
/// `"-5"`、`"99999999999"` 全部解析失败落到 DEFAULT_BLOCK_SIZE(512)；
/// 而 JS 的 parseInt 分别给出 4 / -5 / 99999999999，再夹到 8 / 8 / 1468。
/// 现场 Rommon 与 U-Boot 的 blksize 选项五花八门，同一份 RRQ 在两套实现下
/// 协商出不同块大小，会让「回退到 JS」变成一次真实的行为变化。
fn is_js_whitespace(c: char) -> bool {
    // JS 空白包含 BOM，但不包含 Rust 视为空白的 NEXT LINE。
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub fn clamp_block_size(raw: Option<&str>) -> u16 {
    raw.map(|s| s.trim_start_matches(is_js_whitespace))
        .and_then(parse_int_prefix)
        .map(|n| n.clamp(MIN_BLOCK_SIZE as i64, MAX_BLOCK_SIZE as i64) as u16)
        .unwrap_or(DEFAULT_BLOCK_SIZE)
}

pub fn clamp_window_size(raw: Option<&str>) -> u16 {
    raw.map(|s| s.trim_start_matches(is_js_whitespace))
        .and_then(parse_int_prefix)
        .map(|n| n.clamp(MIN_WINDOW_SIZE as i64, MAX_WINDOW_SIZE as i64) as u16)
        .unwrap_or(DEFAULT_WINDOW_SIZE)
}

/// parseInt 的十进制前缀解析：溢出时饱和到 i64 边界（随后一律被夹到块大小范围）。
fn parse_int_prefix(text: &str) -> Option<i64> {
    let mut chars = text.chars().peekable();
    let negative = match chars.peek() {
        Some('-') => {
            chars.next();
            true
        }
        Some('+') => {
            chars.next();
            false
        }
        _ => false,
    };
    let mut value: i64 = 0;
    let mut digits = 0usize;
    while let Some(&ch) = chars.peek() {
        let Some(digit) = ch.to_digit(10) else { break };
        chars.next();
        digits += 1;
        value = value.saturating_mul(10).saturating_add(digit as i64);
    }
    if digits == 0 {
        return None;
    }
    Some(if negative { value.saturating_neg() } else { value })
}

pub fn error_packet(code: u16, message: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + message.len());
    out.extend_from_slice(&OP_ERROR.to_be_bytes());
    out.extend_from_slice(&code.to_be_bytes());
    out.extend_from_slice(&latin1_encode(message));
    out.push(0);
    out
}

pub fn data_packet(block: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&OP_DATA.to_be_bytes());
    out.extend_from_slice(&block.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn oack_packet(options: &[(String, String)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + options.len() * 16);
    out.extend_from_slice(&OP_OACK.to_be_bytes());
    for (key, value) in options {
        out.extend_from_slice(&latin1_encode(key));
        out.push(0);
        out.extend_from_slice(&latin1_encode(value));
        out.push(0);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rrq_options() {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"fw.bin\0octet\0blksize\0");
        payload.extend_from_slice(b"1024\0tsize\0");
        payload.extend_from_slice(b"0\0");
        let req = parse_rrq(&payload).unwrap();
        assert_eq!(req.filename, "fw.bin");
        assert_eq!(req.options[0], ("blksize".to_string(), "1024".to_string()));
    }

    #[test]
    fn clamps_window_size() {
        assert_eq!(clamp_window_size(None), DEFAULT_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("0")), MIN_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("-5")), MIN_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("4.9")), 4);
        assert_eq!(clamp_window_size(Some("\u{feff}4")), 4);
        assert_eq!(clamp_window_size(Some("\u{85}4")), DEFAULT_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("64")), MAX_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("bad")), DEFAULT_WINDOW_SIZE);
        assert_eq!(clamp_window_size(Some("  +12x")), 12);
    }

    #[test]
    fn clamps_block_size() {
        assert_eq!(clamp_block_size(Some("4")), MIN_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("9000")), MAX_BLOCK_SIZE);
        assert_eq!(clamp_block_size(None), DEFAULT_BLOCK_SIZE);
    }

    #[test]
    fn clamps_like_parse_int() {
        // 这四种在旧实现里全部落到 512，与 JS 的 parseInt 不一致
        assert_eq!(clamp_block_size(Some("-5")), MIN_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("4.9")), MIN_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("99999999999")), MAX_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("  1468abc")), MAX_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("+1024")), 1024);
        assert_eq!(clamp_block_size(Some("\u{feff}1024")), 1024);
        assert_eq!(clamp_block_size(Some("\u{85}1024")), DEFAULT_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("s512")), DEFAULT_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("")), DEFAULT_BLOCK_SIZE);
    }
}

