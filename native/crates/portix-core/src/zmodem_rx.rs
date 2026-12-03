//! 纯 Rust ZMODEM 流式接收状态机。
//!
//! 为什么把接收端从 `zmodem2::Receiver` 拆出来：
//! 1. `zmodem2 0.7.3` 只在 `ZSINIT` 里跳过 `ZHEX` 头的 `\r\n\x11` 尾缀，
//!    遇到 `ZHEX ZFILE` / `ZHEX ZDATA`（如 `lab-sftp-server` 与部分老式 `sz`）
//!    会把尾缀喂进数据子包并报 `unexpected CRC-16`；
//! 2. `zmodem2` 的静态子包缓冲只有 1024 字节，收到 `sz -8` / 8KB 子包会直接 `OutOfMemory`。
//!
//! 本模块使用 `Vec` 缓冲把单子包上限放宽到 64KB，统一跳过所有带子包的 `ZHEX`
//! 头尾缀，并维持完全相同的 caller-driven 背压与恢复语义（发送端仍复用 `zmodem2::Sender`）。

use std::cmp::min;
use std::collections::VecDeque;

use crc32fast::Hasher as Crc32Hasher;

use crate::zmodem::{crc16_xmodem, decode_name, hex_char, hex_value, ZmodemFileInfo};

const ZPAD: u8 = b'*';
const ZDLE: u8 = 0x18;
const XON: u8 = 0x11;

const MAX_SUBPACKET_SIZE: usize = 64 * 1024;
const MAX_ZRPOS_RETRIES: u8 = 10;
const ABORT_SEQUENCE: [u8; 20] = [
    0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
    0x08, 0x08, 0x08, 0x08,
];

const FRAME_ZRQINIT: u8 = 0;
const FRAME_ZRINIT: u8 = 1;
const FRAME_ZSINIT: u8 = 2;
const FRAME_ZACK: u8 = 3;
const FRAME_ZFILE: u8 = 4;
const FRAME_ZSKIP: u8 = 5;
const FRAME_ZNAK: u8 = 6;
const FRAME_ZABORT: u8 = 7;
const FRAME_ZFIN: u8 = 8;
const FRAME_ZRPOS: u8 = 9;
const FRAME_ZDATA: u8 = 10;
const FRAME_ZEOF: u8 = 11;
const FRAME_ZCAN: u8 = 16;
const FRAME_ZCHALLENGE: u8 = 14;
const FRAME_ZFREECNT: u8 = 17;

const ZRINIT_CANFDX: u8 = 0x01;
const ZRINIT_CANOVIO: u8 = 0x02;
const ZRINIT_CANFC32: u8 = 0x20;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Encoding {
    ZBin,
    ZHex,
    ZBin32,
}

impl Encoding {
    fn from_wire(byte: u8) -> Result<Self, String> {
        match byte {
            b'A' => Ok(Self::ZBin),
            b'B' => Ok(Self::ZHex),
            b'C' => Ok(Self::ZBin32),
            _ => Err(format!("不支持的 ZMODEM 帧头编码 0x{byte:02x}")),
        }
    }

    fn raw_header_len(self) -> usize {
        match self {
            Self::ZBin => 7,
            Self::ZHex => 14,
            Self::ZBin32 => 9,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SubpacketType {
    Zcrce,
    Zcrcg,
    Zcrcq,
    Zcrcw,
}

impl SubpacketType {
    fn from_wire(byte: u8) -> Option<Self> {
        match byte {
            b'h' => Some(Self::Zcrce),
            b'i' => Some(Self::Zcrcg),
            b'j' => Some(Self::Zcrcq),
            b'k' => Some(Self::Zcrcw),
            _ => None,
        }
    }

    fn wire_byte(self) -> u8 {
        match self {
            Self::Zcrce => b'h',
            Self::Zcrcg => b'i',
            Self::Zcrcq => b'j',
            Self::Zcrcw => b'k',
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Header {
    encoding: Encoding,
    frame: u8,
    bytes4: [u8; 4],
}

impl Header {
    fn count(&self) -> u32 {
        u32::from_le_bytes(self.bytes4)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ReceiverPhase {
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
enum TrailerStep {
    Cr,
    Lf,
    Xon,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SubpacketPhase {
    Idle,
    SkipTrailer(TrailerStep),
    Reading,
    Crc(SubpacketType),
    Writing(SubpacketType),
}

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

enum CrcCalc {
    Crc16(u16),
    Crc32(Crc32Hasher),
}

impl CrcCalc {
    fn new(encoding: Encoding) -> Self {
        if encoding == Encoding::ZBin32 {
            Self::Crc32(Crc32Hasher::new())
        } else {
            Self::Crc16(0)
        }
    }

    fn reset(&mut self, encoding: Encoding) {
        *self = Self::new(encoding);
    }

    fn update_byte(&mut self, byte: u8) {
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

    fn verify(&self, bytes: &[u8]) -> Result<(), String> {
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

struct HeaderReader {
    state: HeaderReadState,
    zpad: ZpadState,
    encoding: Option<Encoding>,
    expected_len: usize,
    escape_pending: bool,
    resyncing: bool,
    buf: Vec<u8>,
}

impl HeaderReader {
    fn new() -> Self {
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

    fn reset(&mut self) {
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

    fn step(&mut self, byte: u8) -> Result<Option<Header>, String> {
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

pub(crate) struct StreamReceiver {
    state: ReceiverPhase,
    manual_accept: bool,
    buffer_len: u16,
    overlapped_io: bool,
    file_active: bool,
    count: u32,
    corrupt_retries: u8,
    header_reader: HeaderReader,
    data_encoding: Encoding,
    subpacket_state: SubpacketPhase,
    subpacket_escape_pending: bool,
    crc: CrcCalc,
    crc_buf: [u8; 4],
    crc_read: usize,
    buf: Vec<u8>,
    buf_write_offset: usize,
    outgoing: Vec<u8>,
    outgoing_offset: usize,
    pending_events: VecDeque<RxEvent>,
    pending_abort: bool,
    can_count: u8,
    file_info: ZmodemFileInfo,
}

impl StreamReceiver {
    pub(crate) fn new(manual_accept: bool) -> Self {
        let mut receiver = Self {
            state: ReceiverPhase::SessionBegin,
            manual_accept,
            buffer_len: 0,
            overlapped_io: true,
            file_active: false,
            count: 0,
            corrupt_retries: 0,
            header_reader: HeaderReader::new(),
            data_encoding: Encoding::ZBin,
            subpacket_state: SubpacketPhase::Idle,
            subpacket_escape_pending: false,
            crc: CrcCalc::new(Encoding::ZBin),
            crc_buf: [0; 4],
            crc_read: 0,
            buf: Vec::new(),
            buf_write_offset: 0,
            outgoing: Vec::new(),
            outgoing_offset: 0,
            pending_events: VecDeque::new(),
            pending_abort: false,
            can_count: 0,
            file_info: ZmodemFileInfo::default(),
        };
        receiver.queue_zrinit();
        receiver
    }

    pub(crate) fn submit_wire(&mut self, input: &[u8]) -> Result<usize, String> {
        let mut consumed = 0usize;
        while consumed < input.len() {
            if self.blocked() {
                break;
            }
            let byte = input[consumed];
            consumed += 1;

            if byte == ZDLE {
                self.can_count = self.can_count.saturating_add(1);
                if self.can_count >= 5 {
                    self.state = ReceiverPhase::SessionEnd;
                    self.subpacket_state = SubpacketPhase::Idle;
                    self.header_reader.reset();
                    self.pending_events.push_back(RxEvent::Aborted);
                    break;
                }
            } else {
                self.can_count = 0;
            }

            if matches!(
                self.state,
                ReceiverPhase::FileReadingSubpacket
                    | ReceiverPhase::FileReadingMetadata
                    | ReceiverPhase::SinitReadingData
            ) {
                self.step_subpacket(byte)?;
                continue;
            }

            match self.header_reader.step(byte) {
                Ok(Some(header)) => self.handle_header(header)?,
                Ok(None) => {}
                Err(err) => {
                    self.queue_hex(FRAME_ZNAK, 0);
                    return Err(err);
                }
            }
        }
        Ok(consumed)
    }

    pub(crate) fn poll(&mut self) -> RxAction<'_> {
        if self.pending_abort {
            if self.outgoing() {
                return RxAction::WriteWire(&self.outgoing[self.outgoing_offset..]);
            }
            self.pending_abort = false;
        }
        if let Some(event) = self.pending_events.pop_front() {
            return RxAction::Event(event);
        }
        if self.outgoing() {
            return RxAction::WriteWire(&self.outgoing[self.outgoing_offset..]);
        }
        if matches!(self.subpacket_state, SubpacketPhase::Writing(_))
            && self.buf_write_offset < self.buf.len()
        {
            return RxAction::WriteFile(&self.buf[self.buf_write_offset..]);
        }
        RxAction::Idle
    }

    pub(crate) fn wire_written(&mut self, n: usize) {
        let remaining = self.outgoing.len().saturating_sub(self.outgoing_offset);
        self.outgoing_offset += min(n, remaining);
        if self.outgoing_offset >= self.outgoing.len() {
            self.outgoing.clear();
            self.outgoing_offset = 0;
        }
    }

    pub(crate) fn file_written(&mut self, n: usize) -> Result<(), String> {
        let SubpacketPhase::Writing(packet) = self.subpacket_state else {
            return Ok(());
        };
        let remaining = self.buf.len().saturating_sub(self.buf_write_offset);
        self.buf_write_offset += min(n, remaining);
        if self.buf_write_offset < self.buf.len() {
            return Ok(());
        }
        self.finish_subpacket(packet)
    }

    pub(crate) fn accept_file_at(&mut self, offset: u32) -> Result<(), String> {
        if self.state != ReceiverPhase::FileWaitingAccept {
            return Err("当前没有等待确认的接收文件".to_string());
        }
        self.count = offset;
        self.state = ReceiverPhase::FileBegin;
        self.queue_hex(FRAME_ZRPOS, offset);
        Ok(())
    }

    pub(crate) fn skip_file(&mut self) -> Result<(), String> {
        if self.state != ReceiverPhase::FileWaitingAccept {
            return Err("当前没有等待确认的接收文件".to_string());
        }
        self.file_active = false;
        self.state = ReceiverPhase::FileBegin;
        self.queue_hex(FRAME_ZSKIP, 0);
        Ok(())
    }

    pub(crate) fn timeout(&mut self) {
        if matches!(
            self.state,
            ReceiverPhase::SessionBegin | ReceiverPhase::FileBegin
        ) && !self.outgoing()
        {
            self.queue_zrinit();
        }
    }

    pub(crate) fn abort(&mut self) {
        self.state = ReceiverPhase::SessionEnd;
        self.subpacket_state = SubpacketPhase::Idle;
        self.outgoing.clear();
        self.outgoing_offset = 0;
        self.outgoing.extend_from_slice(&ABORT_SEQUENCE);
        self.pending_abort = true;
        self.pending_events.push_back(RxEvent::Aborted);
    }

    fn outgoing(&self) -> bool {
        self.outgoing_offset < self.outgoing.len()
    }

    fn blocked(&self) -> bool {
        self.outgoing()
            || !self.pending_events.is_empty()
            || matches!(self.subpacket_state, SubpacketPhase::Writing(_))
            || self.state == ReceiverPhase::SessionEnd
    }

    fn queue_zrinit(&mut self) {
        let mut flags = [0u8; 4];
        flags[0..2].copy_from_slice(&self.buffer_len.to_le_bytes());
        let mut cap = ZRINIT_CANFDX | ZRINIT_CANFC32;
        if self.overlapped_io {
            cap |= ZRINIT_CANOVIO;
        }
        flags[3] = cap;
        self.queue_hex_bytes(FRAME_ZRINIT, flags);
    }

    fn queue_hex(&mut self, frame: u8, count: u32) {
        self.queue_hex_bytes(frame, count.to_le_bytes());
    }

    fn queue_hex_bytes(&mut self, frame: u8, args: [u8; 4]) {
        let mut payload = [0u8; 5];
        payload[0] = frame;
        payload[1..].copy_from_slice(&args);
        let crc = crc16_xmodem(&payload).to_be_bytes();
        self.outgoing.extend_from_slice(&[ZPAD, ZPAD, ZDLE, b'B']);
        for byte in payload.iter().chain(crc.iter()) {
            self.outgoing.push(hex_char(byte >> 4));
            self.outgoing.push(hex_char(byte & 0x0f));
        }
        self.outgoing.extend_from_slice(b"\r\n");
        if frame != FRAME_ZACK && frame != FRAME_ZFIN {
            self.outgoing.push(XON);
        }
    }

    fn handle_header(&mut self, header: Header) -> Result<(), String> {
        match header.frame {
            FRAME_ZRQINIT | FRAME_ZDATA if self.state == ReceiverPhase::SessionBegin => {
                self.queue_zrinit();
            }
            FRAME_ZSINIT if self.state == ReceiverPhase::SessionBegin => {
                self.enter_subpacket_phase(header.encoding, ReceiverPhase::SinitReadingData);
            }
            FRAME_ZFILE
                if matches!(
                    self.state,
                    ReceiverPhase::SessionBegin | ReceiverPhase::FileBegin
                ) =>
            {
                self.enter_subpacket_phase(header.encoding, ReceiverPhase::FileReadingMetadata);
            }
            FRAME_ZDATA
                if matches!(
                    self.state,
                    ReceiverPhase::FileBegin | ReceiverPhase::FileWaitingSubpacket
                ) =>
            {
                if header.count() != self.count {
                    self.header_reader.resyncing = true;
                    self.queue_hex(FRAME_ZRPOS, self.count);
                    return Ok(());
                }
                self.enter_subpacket_phase(header.encoding, ReceiverPhase::FileReadingSubpacket);
            }
            FRAME_ZEOF
                if (self.state == ReceiverPhase::FileWaitingSubpacket
                    || (self.state == ReceiverPhase::FileBegin && self.file_active))
                    && header.count() == self.count =>
            {
                self.queue_zrinit();
                self.state = ReceiverPhase::FileBegin;
                self.file_active = false;
                self.pending_events.push_back(RxEvent::FileCompleted);
            }
            FRAME_ZCHALLENGE => {
                self.queue_hex(FRAME_ZACK, header.count());
            }
            FRAME_ZFREECNT => {
                self.queue_hex(FRAME_ZACK, 0);
            }
            FRAME_ZABORT | FRAME_ZCAN => {
                self.state = ReceiverPhase::SessionEnd;
                self.pending_events.push_back(RxEvent::Aborted);
            }
            FRAME_ZFIN
                if matches!(
                    self.state,
                    ReceiverPhase::FileWaitingSubpacket | ReceiverPhase::FileBegin
                ) =>
            {
                self.queue_hex(FRAME_ZFIN, 0);
                self.state = ReceiverPhase::SessionEnd;
                self.pending_events.push_back(RxEvent::SessionCompleted);
            }
            _ => {}
        }
        Ok(())
    }

    fn enter_subpacket_phase(&mut self, header_encoding: Encoding, next_state: ReceiverPhase) {
        self.data_encoding = match header_encoding {
            Encoding::ZHex => Encoding::ZBin,
            other => other,
        };
        self.state = next_state;
        self.subpacket_state = if header_encoding == Encoding::ZHex {
            SubpacketPhase::SkipTrailer(TrailerStep::Cr)
        } else {
            SubpacketPhase::Reading
        };
        self.subpacket_escape_pending = false;
        self.crc.reset(self.data_encoding);
        self.crc_read = 0;
        self.buf.clear();
        self.buf_write_offset = 0;
    }

    fn step_subpacket(&mut self, byte: u8) -> Result<(), String> {
        match self.subpacket_state {
            SubpacketPhase::SkipTrailer(step) => {
                /*
                 * 按 ZHEX 尾缀顺序（[CR]? [LF]? [XON]?）精准消费，既兼容
                 * lrzsz / zmodem.js 的 \r\n\x11（含高位 0x8d/0x8a/0x91），
                 * 也避免贪婪吞掉子包开头恰巧为换行字节的数据。
                 */
                match step {
                    TrailerStep::Cr => {
                        if byte == b'\r' || byte == 0x8d {
                            self.subpacket_state = SubpacketPhase::SkipTrailer(TrailerStep::Lf);
                            return Ok(());
                        }
                        if byte == b'\n' || byte == 0x8a {
                            self.subpacket_state = SubpacketPhase::SkipTrailer(TrailerStep::Xon);
                            return Ok(());
                        }
                        if byte == XON || byte == 0x91 {
                            self.subpacket_state = SubpacketPhase::Reading;
                            return Ok(());
                        }
                    }
                    TrailerStep::Lf => {
                        if byte == b'\n' || byte == 0x8a {
                            self.subpacket_state = SubpacketPhase::SkipTrailer(TrailerStep::Xon);
                            return Ok(());
                        }
                        if byte == XON || byte == 0x91 {
                            self.subpacket_state = SubpacketPhase::Reading;
                            return Ok(());
                        }
                    }
                    TrailerStep::Xon => {
                        if byte == XON || byte == 0x91 {
                            self.subpacket_state = SubpacketPhase::Reading;
                            return Ok(());
                        }
                    }
                }
                self.subpacket_state = SubpacketPhase::Reading;
                self.step_subpacket_data(byte)
            }
            SubpacketPhase::Reading => self.step_subpacket_data(byte),
            SubpacketPhase::Crc(packet) => {
                let Some(unescaped) =
                    unescape_wire_byte(byte, &mut self.subpacket_escape_pending)
                else {
                    return Ok(());
                };
                self.crc_buf[self.crc_read] = unescaped;
                self.crc_read += 1;
                let expected_crc_len = if self.data_encoding == Encoding::ZBin32 {
                    4
                } else {
                    2
                };
                if self.crc_read < expected_crc_len {
                    return Ok(());
                }

                if let Err(err) = self.crc.verify(&self.crc_buf[..expected_crc_len]) {
                    if self.state == ReceiverPhase::FileReadingSubpacket {
                        self.recover_corrupt_subpacket(err)?;
                        return Ok(());
                    }
                    return Err(err);
                }
                self.complete_subpacket_crc(packet)
            }
            SubpacketPhase::Writing(_) | SubpacketPhase::Idle => Ok(()),
        }
    }

    fn step_subpacket_data(&mut self, byte: u8) -> Result<(), String> {
        if self.subpacket_escape_pending {
            self.subpacket_escape_pending = false;
            if let Some(packet) = SubpacketType::from_wire(byte) {
                self.crc.update_byte(packet.wire_byte());
                self.crc_read = 0;
                self.subpacket_state = SubpacketPhase::Crc(packet);
                return Ok(());
            }
            if is_flow_control(byte) {
                self.subpacket_escape_pending = true;
                return Ok(());
            }
            let plain = unzdle(byte);
            return self.push_subpacket_byte(plain);
        }

        if byte == ZDLE {
            self.subpacket_escape_pending = true;
            return Ok(());
        }
        if is_flow_control(byte) {
            return Ok(());
        }
        self.push_subpacket_byte(byte)
    }

    fn push_subpacket_byte(&mut self, byte: u8) -> Result<(), String> {
        if self.buf.len() >= MAX_SUBPACKET_SIZE {
            return Err("ZMODEM 子包超出 64KB 上限".to_string());
        }
        self.crc.update_byte(byte);
        self.buf.push(byte);
        Ok(())
    }

    fn complete_subpacket_crc(&mut self, packet: SubpacketType) -> Result<(), String> {
        if self.state == ReceiverPhase::FileReadingMetadata {
            self.parse_zfile_buf()?;
            self.buf.clear();
            self.buf_write_offset = 0;
            self.crc.reset(self.data_encoding);
            self.subpacket_escape_pending = false;
            self.subpacket_state = SubpacketPhase::Idle;

            let info = self.file_info.clone();
            self.pending_events.push_back(RxEvent::Offer(info));
            if self.manual_accept {
                self.state = ReceiverPhase::FileWaitingAccept;
            } else {
                self.state = ReceiverPhase::FileBegin;
                self.queue_hex(FRAME_ZRPOS, 0);
            }
            return Ok(());
        }

        if self.state == ReceiverPhase::SinitReadingData {
            self.buf.clear();
            self.buf_write_offset = 0;
            self.crc.reset(self.data_encoding);
            self.subpacket_escape_pending = false;
            self.subpacket_state = SubpacketPhase::Idle;
            self.state = ReceiverPhase::SessionBegin;
            self.queue_hex(FRAME_ZACK, 0);
            return Ok(());
        }

        self.buf_write_offset = 0;
        if !self.buf.is_empty() {
            self.subpacket_state = SubpacketPhase::Writing(packet);
            return Ok(());
        }
        self.finish_subpacket(packet)
    }

    fn finish_subpacket(&mut self, packet: SubpacketType) -> Result<(), String> {
        let len = u32::try_from(self.buf.len()).map_err(|_| "子包过大".to_string())?;
        self.count = self
            .count
            .checked_add(len)
            .ok_or_else(|| "文件偏移溢出 4GB".to_string())?;
        self.corrupt_retries = 0;
        self.buf.clear();
        self.buf_write_offset = 0;
        self.crc.reset(self.data_encoding);
        self.subpacket_escape_pending = false;

        match packet {
            SubpacketType::Zcrcw => {
                self.queue_hex(FRAME_ZACK, self.count);
                self.state = ReceiverPhase::FileWaitingSubpacket;
                self.subpacket_state = SubpacketPhase::Idle;
            }
            SubpacketType::Zcrcq => {
                self.queue_hex(FRAME_ZACK, self.count);
                self.subpacket_state = SubpacketPhase::Reading;
            }
            SubpacketType::Zcrcg => {
                self.subpacket_state = SubpacketPhase::Reading;
            }
            SubpacketType::Zcrce => {
                self.state = ReceiverPhase::FileWaitingSubpacket;
                self.subpacket_state = SubpacketPhase::Idle;
            }
        }
        Ok(())
    }

    fn recover_corrupt_subpacket(&mut self, err: String) -> Result<(), String> {
        self.corrupt_retries = self.corrupt_retries.saturating_add(1);
        if self.corrupt_retries > MAX_ZRPOS_RETRIES {
            return Err(err);
        }
        self.buf.clear();
        self.buf_write_offset = 0;
        self.crc.reset(self.data_encoding);
        self.subpacket_escape_pending = false;
        self.subpacket_state = SubpacketPhase::Idle;
        self.state = ReceiverPhase::FileWaitingSubpacket;
        self.header_reader.resyncing = true;
        self.queue_hex(FRAME_ZRPOS, self.count);
        Ok(())
    }

    fn parse_zfile_buf(&mut self) -> Result<(), String> {
        let mut fields = self.buf.split(|&b| b == 0);
        let name_bytes = fields
            .next()
            .filter(|b| !b.is_empty())
            .ok_or_else(|| "ZFILE 缺少文件名".to_string())?;
        let name = decode_name(name_bytes);

        let mut size = Some(0u32);
        let mut modified = None;
        let mut mode = None;
        if let Some(meta_bytes) = fields.next() {
            let mut meta = meta_bytes.split(|&b| b == b' ');
            if let Some(size_bytes) = meta.next() {
                if !size_bytes.is_empty() {
                    let text = std::str::from_utf8(size_bytes)
                        .map_err(|_| "ZFILE 文件大小非 ASCII".to_string())?;
                    size = Some(
                        text.parse::<u32>()
                            .map_err(|_| "ZFILE 文件大小格式非法".to_string())?,
                    );
                }
            }
            modified = meta.next().and_then(parse_octal).filter(|&v| v != 0);
            mode = meta.next().and_then(parse_octal).filter(|&v| v != 0);
        }

        self.file_info = ZmodemFileInfo {
            name,
            size,
            modified,
            mode,
        };
        self.count = 0;
        self.corrupt_retries = 0;
        self.file_active = true;
        Ok(())
    }
}

fn is_flow_control(byte: u8) -> bool {
    matches!(byte, 0x11 | 0x13 | 0x91 | 0x93)
}

fn unzdle(byte: u8) -> u8 {
    match byte {
        0x40..=0x5f | 0xc0..=0xdf => byte ^ 0x40,
        0x6c => 0x7f,
        0x6d => 0xff,
        other => other,
    }
}

fn unescape_wire_byte(byte: u8, escape_pending: &mut bool) -> Option<u8> {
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

fn parse_octal(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    u32::from_str_radix(text, 8).ok()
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
