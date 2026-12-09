use crate::zmodem::{decode_name, ZmodemFileInfo};

use super::protocol::{
    is_flow_control, parse_octal, unescape_wire_byte, unzdle, Encoding, ReceiverPhase, RxEvent,
    SubpacketPhase, SubpacketType, TrailerStep, FRAME_ZACK, FRAME_ZRPOS, MAX_SUBPACKET_SIZE,
    MAX_ZRPOS_RETRIES, XON, ZDLE,
};
use super::receiver::StreamReceiver;

impl StreamReceiver {
    pub(super) fn enter_subpacket_phase(
        &mut self,
        header_encoding: Encoding,
        next_state: ReceiverPhase,
    ) {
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

    pub(super) fn step_subpacket(&mut self, byte: u8) -> Result<(), String> {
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

    pub(super) fn finish_subpacket(&mut self, packet: SubpacketType) -> Result<(), String> {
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
