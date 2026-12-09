use std::cmp::min;
use std::collections::VecDeque;

use crate::zmodem::{crc16_xmodem, hex_char, ZmodemFileInfo};

use super::header::HeaderReader;
use super::protocol::{
    CrcCalc, Encoding, Header, ReceiverPhase, RxAction, RxEvent, SubpacketPhase, ABORT_SEQUENCE,
    FRAME_ZABORT, FRAME_ZACK, FRAME_ZCAN, FRAME_ZCHALLENGE, FRAME_ZDATA, FRAME_ZEOF, FRAME_ZFILE,
    FRAME_ZFIN, FRAME_ZFREECNT, FRAME_ZNAK, FRAME_ZRINIT, FRAME_ZRPOS, FRAME_ZRQINIT,
    FRAME_ZSINIT, FRAME_ZSKIP, XON, ZDLE, ZPAD, ZRINIT_CANFC32, ZRINIT_CANFDX, ZRINIT_CANOVIO,
};

pub(crate) struct StreamReceiver {
    pub(super) state: ReceiverPhase,
    pub(super) manual_accept: bool,
    buffer_len: u16,
    overlapped_io: bool,
    pub(super) file_active: bool,
    pub(super) count: u32,
    pub(super) corrupt_retries: u8,
    pub(super) header_reader: HeaderReader,
    pub(super) data_encoding: Encoding,
    pub(super) subpacket_state: SubpacketPhase,
    pub(super) subpacket_escape_pending: bool,
    pub(super) crc: CrcCalc,
    pub(super) crc_buf: [u8; 4],
    pub(super) crc_read: usize,
    pub(super) buf: Vec<u8>,
    pub(super) buf_write_offset: usize,
    outgoing: Vec<u8>,
    outgoing_offset: usize,
    pub(super) pending_events: VecDeque<RxEvent>,
    pending_abort: bool,
    can_count: u8,
    pub(super) file_info: ZmodemFileInfo,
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

    pub(super) fn queue_hex(&mut self, frame: u8, count: u32) {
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
}
