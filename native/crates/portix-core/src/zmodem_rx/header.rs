use crc32fast::Hasher as Crc32Hasher;

use crate::zmodem::{crc16_xmodem, hex_value};

use super::protocol::{is_flow_control, unescape_wire_byte, Encoding, Header, ZDLE, ZPAD};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HeaderReadState {
    SeekingZpad,
    ReadingEncoding,
    ReadingData,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ZpadState {
    Idle,
    One,
    Two,
}

pub(super) struct HeaderReader {
    state: HeaderReadState,
    zpad: ZpadState,
    encoding: Option<Encoding>,
    expected_len: usize,
    escape_pending: bool,
    pub(super) resyncing: bool,
    buf: Vec<u8>,
}

impl HeaderReader {
    pub(super) fn new() -> Self {
        Self {
            state: HeaderReadState::SeekingZpad,
            zpad: ZpadState::Idle,
            encoding: None,
            expected_len: 0,
            escape_pending: false,
            resyncing: false,
            buf: Vec::with_capacity(16),
        }
    }

    pub(super) fn reset(&mut self) {
        self.state = HeaderReadState::SeekingZpad;
        self.zpad = ZpadState::Idle;
        self.encoding = None;
        self.expected_len = 0;
        self.escape_pending = false;
        self.buf.clear();
    }

    fn advance_zpad(&mut self, byte: u8) -> bool {
        match self.zpad {
            ZpadState::Idle => {
                if byte == ZPAD {
                    self.zpad = ZpadState::One;
                }
            }
            ZpadState::One | ZpadState::Two => {
                if byte == ZDLE {
                    self.zpad = ZpadState::Idle;
                    return true;
                }
                if byte == ZPAD {
                    self.zpad = ZpadState::Two;
                } else {
                    self.zpad = ZpadState::Idle;
                }
            }
        }
        false
    }

    pub(super) fn step(&mut self, byte: u8) -> Result<Option<Header>, String> {
        match self.state {
            HeaderReadState::SeekingZpad => {
                if self.advance_zpad(byte) {
                    self.state = HeaderReadState::ReadingEncoding;
                }
                Ok(None)
            }
            HeaderReadState::ReadingEncoding => {
                let encoding = match Encoding::from_wire(byte) {
                    Ok(enc) => enc,
                    Err(err) => {
                        self.reset();
                        if self.resyncing {
                            return Ok(None);
                        }
                        return Err(err);
                    }
                };
                self.encoding = Some(encoding);
                self.expected_len = encoding.raw_header_len();
                self.escape_pending = false;
                self.buf.clear();
                self.state = HeaderReadState::ReadingData;
                Ok(None)
            }
            HeaderReadState::ReadingData => {
                let Some(encoding) = self.encoding else {
                    self.reset();
                    return if self.resyncing {
                        Ok(None)
                    } else {
                        Err("帧头状态缺失编码类型".to_string())
                    };
                };
                if encoding == Encoding::ZHex {
                    if is_flow_control(byte) {
                        return Ok(None);
                    }
                    self.buf.push(byte);
                } else {
                    let Some(unescaped) = unescape_wire_byte(byte, &mut self.escape_pending) else {
                        return Ok(None);
                    };
                    self.buf.push(unescaped);
                }

                if self.buf.len() < self.expected_len {
                    return Ok(None);
                }

                let decoded = decode_header(encoding, &self.buf);
                self.reset();
                match decoded {
                    Ok(header) => {
                        self.resyncing = false;
                        Ok(Some(header))
                    }
                    Err(err) => {
                        if self.resyncing {
                            Ok(None)
                        } else {
                            Err(err)
                        }
                    }
                }
            }
        }
    }
}

fn decode_header(encoding: Encoding, raw: &[u8]) -> Result<Header, String> {
    let mut decoded = [0u8; 9];
    let payload_and_crc: &[u8] = match encoding {
        Encoding::ZHex => {
            if raw.len() != 14 {
                return Err("ZHEX 头长度非法".to_string());
            }
            for i in 0..7 {
                let hi = hex_value(raw[i * 2])
                    .ok_or_else(|| "ZHEX 头包含非十六进制字符".to_string())?;
                let lo = hex_value(raw[i * 2 + 1])
                    .ok_or_else(|| "ZHEX 头包含非十六进制字符".to_string())?;
                decoded[i] = (hi << 4) | lo;
            }
            &decoded[..7]
        }
        Encoding::ZBin => &raw[..7],
        Encoding::ZBin32 => &raw[..9],
    };

    let payload = &payload_and_crc[..5];
    match encoding {
        Encoding::ZHex | Encoding::ZBin => {
            let expected = crc16_xmodem(payload).to_be_bytes();
            if expected != [payload_and_crc[5], payload_and_crc[6]] {
                return Err("unexpected CRC-16".to_string());
            }
        }
        Encoding::ZBin32 => {
            let mut hasher = Crc32Hasher::new();
            hasher.update(payload);
            let expected = hasher.finalize().to_le_bytes();
            if expected
                != [
                    payload_and_crc[5],
                    payload_and_crc[6],
                    payload_and_crc[7],
                    payload_and_crc[8],
                ]
            {
                return Err("unexpected CRC-32".to_string());
            }
        }
    }

    Ok(Header {
        encoding,
        frame: payload[0],
        bytes4: [payload[1], payload[2], payload[3], payload[4]],
    })
}
