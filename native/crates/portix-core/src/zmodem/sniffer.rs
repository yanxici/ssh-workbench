use std::borrow::Cow;
use std::mem;

use super::codec::{hex_value, ZDLE, ZPAD};
use super::types::ZmodemRole;

#[derive(Default)]
pub(super) struct Sniffer {
    pub(super) pending: Vec<u8>,
}

pub(super) struct Detection {
    pub(super) role: ZmodemRole,
    pub(super) header: Vec<u8>,
}

impl Sniffer {
    /// 返回「可以原样送终端」的字节，以及可选的会话起点。
    ///
    /// 只有出现 `*` 且可能是 ZMODEM 头时才暂存极短尾部；
    /// 普通输出路径不保留任何字节，也不会跨帧累积。
    pub(super) fn feed<'a>(&mut self, input: &'a [u8]) -> (Cow<'a, [u8]>, Option<Detection>) {
        if self.pending.is_empty() && !input.contains(&ZPAD) {
            return (Cow::Borrowed(input), None);
        }

        let mut buf = mem::take(&mut self.pending);
        buf.extend_from_slice(input);
        let mut index = 0usize;
        while index < buf.len() {
            if buf[index] != ZPAD {
                index += 1;
                continue;
            }
            match parse_header(&buf[index..]) {
                HeaderParse::Incomplete => {
                    /*
                     * ZMODEM 最多只有两个 ZPAD。普通输出里的长分隔线
                     * （`********`）不能整段扣住等下一帧，否则终端会短暂
                     * 少一截；只保留末尾两个，前面的立即透传。
                     */
                    let mut keep = buf.len() - index;
                    if buf[index..].iter().all(|byte| *byte == ZPAD) {
                        keep = keep.min(2);
                    }
                    let cut = buf.len() - keep;
                    let passthrough = Cow::Owned(buf[..cut].to_vec());
                    self.pending = buf[cut..].to_vec();
                    return (passthrough, None);
                }
                HeaderParse::Reject => {
                    index += 1;
                }
                HeaderParse::Found(role) => {
                    let passthrough = Cow::Owned(buf[..index].to_vec());
                    return (
                        passthrough,
                        Some(Detection {
                            role,
                            header: buf[index..].to_vec(),
                        }),
                    );
                }
            }
        }
        (Cow::Owned(buf), None)
    }

    pub(super) fn flush_pending(&mut self) -> Vec<u8> {
        mem::take(&mut self.pending)
    }
}

enum HeaderParse {
    Incomplete,
    Reject,
    Found(ZmodemRole),
}

/// 只认真正的会话起始帧：ZHEX/ZBIN/ZBIN32 下的 ZRQINIT(0) / ZRINIT(1)。
fn parse_header(buf: &[u8]) -> HeaderParse {
    let mut index = 0usize;
    while index < buf.len() && buf[index] == ZPAD {
        index += 1;
    }
    if index == buf.len() {
        return HeaderParse::Incomplete;
    }
    if buf[index] != ZDLE {
        return HeaderParse::Reject;
    }
    index += 1;
    if index == buf.len() {
        return HeaderParse::Incomplete;
    }
    let encoding = buf[index];
    index += 1;

    let frame = match encoding {
        // ZHEX：帧类型是两字节十六进制。
        b'B' => {
            if index + 2 > buf.len() {
                return HeaderParse::Incomplete;
            }
            let high = hex_value(buf[index]);
            let low = hex_value(buf[index + 1]);
            let (Some(high), Some(low)) = (high, low) else {
                return HeaderParse::Reject;
            };
            (high << 4) | low
        }
        // ZBIN / ZBIN32：帧类型紧跟编码字节。
        b'A' | b'C' => {
            if index >= buf.len() {
                return HeaderParse::Incomplete;
            }
            buf[index]
        }
        _ => return HeaderParse::Reject,
    };

    match frame {
        0 => HeaderParse::Found(ZmodemRole::Receive),
        1 => HeaderParse::Found(ZmodemRole::Send),
        _ => HeaderParse::Reject,
    }
}
