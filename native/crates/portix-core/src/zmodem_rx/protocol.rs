use crc32fast::Hasher as Crc32Hasher;

use crate::zmodem::ZmodemFileInfo;

pub(super) const ZPAD: u8 = b'*';
pub(super) const ZDLE: u8 = 0x18;
pub(super) const XON: u8 = 0x11;

pub(super) const MAX_SUBPACKET_SIZE: usize = 64 * 1024;
pub(super) const MAX_ZRPOS_RETRIES: u8 = 10;
pub(super) const ABORT_SEQUENCE: [u8; 20] = [
    0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
    0x08, 0x08, 0x08, 0x08,
];

pub(super) const FRAME_ZRQINIT: u8 = 0;
pub(super) const FRAME_ZRINIT: u8 = 1;
pub(super) const FRAME_ZSINIT: u8 = 2;
pub(super) const FRAME_ZACK: u8 = 3;
pub(super) const FRAME_ZFILE: u8 = 4;
pub(super) const FRAME_ZSKIP: u8 = 5;
pub(super) const FRAME_ZNAK: u8 = 6;
pub(super) const FRAME_ZABORT: u8 = 7;
pub(super) const FRAME_ZFIN: u8 = 8;
pub(super) const FRAME_ZRPOS: u8 = 9;
pub(super) const FRAME_ZDATA: u8 = 10;
pub(super) const FRAME_ZEOF: u8 = 11;
pub(super) const FRAME_ZCAN: u8 = 16;
pub(super) const FRAME_ZCHALLENGE: u8 = 14;
pub(super) const FRAME_ZFREECNT: u8 = 17;

pub(super) const ZRINIT_CANFDX: u8 = 0x01;
pub(super) const ZRINIT_CANOVIO: u8 = 0x02;
pub(super) const ZRINIT_CANFC32: u8 = 0x20;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Encoding {
    ZBin,
    ZHex,
    ZBin32,
}

impl Encoding {
    pub(super) fn from_wire(byte: u8) -> Result<Self, String> {
        match byte {
            b'A' => Ok(Self::ZBin),
            b'B' => Ok(Self::ZHex),
            b'C' => Ok(Self::ZBin32),
            _ => Err(format!("不支持的 ZMODEM 帧头编码 0x{byte:02x}")),
        }
    }

    pub(super) fn raw_header_len(self) -> usize {
        match self {
            Self::ZBin => 7,
            Self::ZHex => 14,
            Self::ZBin32 => 9,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum SubpacketType {
    Zcrce,
    Zcrcg,
    Zcrcq,
    Zcrcw,
}

impl SubpacketType {
    pub(super) fn from_wire(byte: u8) -> Option<Self> {
        match byte {
            b'h' => Some(Self::Zcrce),
            b'i' => Some(Self::Zcrcg),
            b'j' => Some(Self::Zcrcq),
            b'k' => Some(Self::Zcrcw),
            _ => None,
        }
    }

    pub(super) fn wire_byte(self) -> u8 {
        match self {
            Self::Zcrce => b'h',
            Self::Zcrcg => b'i',
            Self::Zcrcq => b'j',
            Self::Zcrcw => b'k',
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Header {
    pub(super) encoding: Encoding,
    pub(super) frame: u8,
    pub(super) bytes4: [u8; 4],
}

impl Header {
    pub(super) fn count(&self) -> u32 {
        u32::from_le_bytes(self.bytes4)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ReceiverPhase {
    SessionBegin,
    SinitReadingData,
    FileBegin,
    FileReadingMetadata,
    FileWaitingAccept,
    FileWaitingSubpacket,
    FileReadingSubpacket,
    SessionEnd,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TrailerStep {
    Cr,
    Lf,
    Xon,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum SubpacketPhase {
    Idle,
    SkipTrailer(TrailerStep),
    Reading,
    Crc(SubpacketType),
    Writing(SubpacketType),
}

pub(crate) enum RxEvent {
    Offer(ZmodemFileInfo),
    FileCompleted,
    SessionCompleted,
    Aborted,
}

pub(crate) enum RxAction<'a> {
    WriteWire(&'a [u8]),
    WriteFile(&'a [u8]),
    Event(RxEvent),
    Idle,
}

pub(super) enum CrcCalc {
    Crc16(u16),
    Crc32(Crc32Hasher),
}

impl CrcCalc {
    pub(super) fn new(encoding: Encoding) -> Self {
        if encoding == Encoding::ZBin32 {
            Self::Crc32(Crc32Hasher::new())
        } else {
            Self::Crc16(0)
        }
    }

    pub(super) fn reset(&mut self, encoding: Encoding) {
        *self = Self::new(encoding);
    }

    pub(super) fn update_byte(&mut self, byte: u8) {
        match self {
            Self::Crc16(crc) => {
                *crc ^= u16::from(byte) << 8;
                for _ in 0..8 {
                    *crc = if *crc & 0x8000 != 0 {
                        (*crc << 1) ^ 0x1021
                    } else {
                        *crc << 1
                    };
                }
            }
            Self::Crc32(hasher) => hasher.update(&[byte]),
        }
    }

    pub(super) fn verify(&self, bytes: &[u8]) -> Result<(), String> {
        match self {
            Self::Crc16(crc) => {
                if bytes.len() < 2 || crc.to_be_bytes() != [bytes[0], bytes[1]] {
                    return Err("unexpected CRC-16".to_string());
                }
                Ok(())
            }
            Self::Crc32(hasher) => {
                let sum = hasher.clone().finalize().to_le_bytes();
                if bytes.len() < 4 || sum != [bytes[0], bytes[1], bytes[2], bytes[3]] {
                    return Err("unexpected CRC-32".to_string());
                }
                Ok(())
            }
        }
    }
}

pub(super) fn is_flow_control(byte: u8) -> bool {
    matches!(byte, 0x11 | 0x13 | 0x91 | 0x93)
}

pub(super) fn unzdle(byte: u8) -> u8 {
    match byte {
        0x40..=0x5f | 0xc0..=0xdf => byte ^ 0x40,
        0x6c => 0x7f,
        0x6d => 0xff,
        other => other,
    }
}

pub(super) fn unescape_wire_byte(byte: u8, escape_pending: &mut bool) -> Option<u8> {
    if *escape_pending {
        if is_flow_control(byte) {
            return None;
        }
        *escape_pending = false;
        return Some(unzdle(byte));
    }
    if byte == ZDLE {
        *escape_pending = true;
        return None;
    }
    if is_flow_control(byte) {
        return None;
    }
    Some(byte)
}

pub(super) fn parse_octal(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    u32::from_str_radix(text, 8).ok()
}
