//! TFTP 数据面：先落纯 Rust 协议核心，napi 绑定在后续阶段接入。
//!
//! 本阶段 Tier 2 的 TFTP 仍走原 JS 实现（见交付报告），这里保留
//! 编解码与块大小协商的纯函数，方便下一阶段接入 `tokio::net::UdpSocket`
//! 时直接复用，不用再从 TS 里反推协议细节。

pub const OP_RRQ: u16 = 1;
pub const OP_WRQ: u16 = 2;
pub const OP_DATA: u16 = 3;
pub const OP_ACK: u16 = 4;
pub const OP_ERROR: u16 = 5;
pub const OP_OACK: u16 = 6;

pub const DEFAULT_BLOCK_SIZE: u16 = 512;
pub const MAX_BLOCK_SIZE: u16 = 1468;
pub const MIN_BLOCK_SIZE: u16 = 8;

pub struct Rrq {
    pub filename: String,
    pub options: Vec<(String, String)>,
}

pub fn parse_rrq(payload: &[u8]) -> Option<Rrq> {
    let text = String::from_utf8_lossy(payload);
    let mut parts = text.split('\0');
    let filename = parts.next()?.to_string();
    let mode = parts.next()?.to_ascii_lowercase();
    if filename.is_empty() || mode.is_empty() {
        return None;
    }
    let rest: Vec<&str> = parts.collect();
    let mut options = Vec::new();
    let mut idx = 0usize;
    while idx + 1 < rest.len() {
        let key = rest[idx].to_ascii_lowercase();
        if !key.is_empty() {
            options.push((key, rest[idx + 1].to_string()));
        }
        idx += 2;
    }
    Some(Rrq { filename, options })
}

pub fn clamp_block_size(raw: Option<&str>) -> u16 {
    raw.and_then(|value| value.parse::<u32>().ok())
        .map(|n| n.clamp(MIN_BLOCK_SIZE as u32, MAX_BLOCK_SIZE as u32) as u16)
        .unwrap_or(DEFAULT_BLOCK_SIZE)
}

pub fn error_packet(code: u16, message: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + message.len());
    out.extend_from_slice(&OP_ERROR.to_be_bytes());
    out.extend_from_slice(&code.to_be_bytes());
    out.extend_from_slice(message.as_bytes());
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
        out.extend_from_slice(key.as_bytes());
        out.push(0);
        out.extend_from_slice(value.as_bytes());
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
    fn clamps_block_size() {
        assert_eq!(clamp_block_size(Some("4")), MIN_BLOCK_SIZE);
        assert_eq!(clamp_block_size(Some("9000")), MAX_BLOCK_SIZE);
        assert_eq!(clamp_block_size(None), DEFAULT_BLOCK_SIZE);
    }
}

