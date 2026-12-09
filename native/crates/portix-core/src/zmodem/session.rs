use super::codec::encode_hex_header;
use super::engine::Machine;
use super::sniffer::Sniffer;
use super::types::{
    ZmodemEvent, ZmodemFeedResult, ZmodemFileChunk, ZmodemFileInfo, ZmodemReadRequest, ZmodemRole,
};

pub struct ZmodemSession {
    pub(super) sniffer: Sniffer,
    pub(super) machine: Option<Machine>,
    pub(super) role: Option<ZmodemRole>,
    pub(super) manual_receive: bool,
    pub(super) offer_pending: bool,
    pub(super) receive_offset: u32,
    pub(super) receive_index: u32,
    pub(super) send_files: Vec<ZmodemFileInfo>,
    pub(super) send_index: usize,
    pub(super) send_active: bool,
    pub(super) send_file_size: u32,
    /** 已从本地文件真正读到的最高偏移（含重传跳过的空洞） */
    pub(super) send_high_water: u32,
    /** 当前 ReadFile 请求的起点；submit_file 用它还原本块的偏移 */
    pub(super) send_request_offset: Option<u32>,
    pub(super) finish_requested: bool,
    pub(super) pending_input: Vec<u8>,
    pub(super) passthrough: Vec<u8>,
    pub(super) to_server: Vec<u8>,
    pub(super) file_writes: Vec<ZmodemFileChunk>,
    pub(super) events: Vec<ZmodemEvent>,
    pub(super) read_request: Option<ZmodemReadRequest>,
    pub(super) done: bool,
    pub(super) error: Option<String>,
}

impl Default for ZmodemSession {
    fn default() -> Self {
        Self::new(true)
    }
}

impl ZmodemSession {
    pub fn new(manual_receive: bool) -> Self {
        Self {
            sniffer: Sniffer::default(),
            machine: None,
            role: None,
            manual_receive,
            offer_pending: false,
            receive_offset: 0,
            receive_index: 0,
            send_files: Vec::new(),
            send_index: 0,
            send_active: false,
            send_file_size: 0,
            send_high_water: 0,
            send_request_offset: None,
            finish_requested: false,
            pending_input: Vec::new(),
            passthrough: Vec::new(),
            to_server: Vec::new(),
            file_writes: Vec::new(),
            events: Vec::new(),
            read_request: None,
            done: false,
            error: None,
        }
    }

    pub fn direction(&self) -> Option<ZmodemRole> {
        self.role
    }

    pub fn is_active(&self) -> bool {
        self.machine.is_some() && !self.done
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    pub fn feed(&mut self, input: &[u8]) -> ZmodemFeedResult {
        if self.done {
            self.passthrough.extend_from_slice(input);
            return self.take_result();
        }

        if self.machine.is_none() {
            let (passthrough, detection) = self.sniffer.feed(input);
            let Some(detection) = detection else {
                /*
                 * 调用方现在只在疑似帧头（0x18 / 跨帧 `*`）时才创建会话，
                 * 未命中时必须把这一帧完整还回去：调用方已经不再用原文兜底，
                 * 否则命中失败的分帧会被无声吞掉。
                 */
                self.passthrough.extend_from_slice(&passthrough);
                return self.take_result();
            };
            self.passthrough.extend_from_slice(&passthrough);
            self.role = Some(detection.role);
            self.start_machine(detection.role);
            self.pump();
            self.ingest(&detection.header);
            return self.take_result();
        }

        self.ingest(input);
        self.take_result()
    }

    /// 嗅探尾部在空闲时放行，避免普通输出最后一个 `*` 卡在缓冲区里。
    pub fn flush_pending(&mut self) -> Vec<u8> {
        if self.machine.is_some() {
            return Vec::new();
        }
        self.sniffer.flush_pending()
    }

    pub fn accept_receive(&mut self, offset: u32) -> Result<ZmodemFeedResult, String> {
        if !self.offer_pending {
            return Err("当前没有等待确认的接收文件".to_string());
        }
        match self.machine.as_mut() {
            Some(Machine::Receive(receiver)) => {
                receiver
                    .accept_file_at(offset)
                    .map_err(|err| format!("接收文件失败：{err}"))?;
                self.receive_offset = offset;
                self.offer_pending = false;
                self.pump_and_resume();
                Ok(self.take_result())
            }
            _ => Err("当前会话不是接收方向".to_string()),
        }
    }

    pub fn skip_receive(&mut self) -> Result<ZmodemFeedResult, String> {
        if !self.offer_pending {
            return Err("当前没有等待确认的接收文件".to_string());
        }
        match self.machine.as_mut() {
            Some(Machine::Receive(receiver)) => {
                receiver
                    .skip_file()
                    .map_err(|err| format!("跳过文件失败：{err}"))?;
                self.offer_pending = false;
                self.pump_and_resume();
                Ok(self.take_result())
            }
            _ => Err("当前会话不是接收方向".to_string()),
        }
    }

    pub fn start_send(&mut self, files: Vec<ZmodemFileInfo>) -> Result<ZmodemFeedResult, String> {
        if matches!(self.role, Some(ZmodemRole::Receive)) {
            return Err("当前会话不是发送方向".to_string());
        }
        if files.is_empty() {
            return Err("没有可发送的文件".to_string());
        }
        self.send_files = files;
        self.send_index = 0;
        self.send_active = false;
        self.finish_requested = false;
        self.maybe_start_send()?;
        self.pump();
        Ok(self.take_result())
    }

    pub fn submit_file(&mut self, data: &[u8]) -> Result<ZmodemFeedResult, String> {
        match self.machine.as_mut() {
            Some(Machine::Send(sender)) => {
                sender
                    .submit_file(data)
                    .map_err(|err| format!("提交发送数据失败：{err}"))?;
                /*
                 * 不能用「累计提交长度」当文件进度：ZRPOS 续传会从非 0
                 * 偏移开始，丢包重传也会重复提交同一段。真正的水位是
                 * 请求偏移 + 本块长度。
                 */
                let offset = self.send_request_offset.take().unwrap_or(0);
                let length =
                    u32::try_from(data.len()).map_err(|_| "发送块过大".to_string())?;
                self.send_high_water = self
                    .send_high_water
                    .max(offset.saturating_add(length));
                self.pump();
                Ok(self.take_result())
            }
            _ => Err("当前会话不是发送方向".to_string()),
        }
    }

    pub fn file_written(&mut self, bytes: usize) -> Result<ZmodemFeedResult, String> {
        match self.machine.as_mut() {
            Some(Machine::Receive(receiver)) => {
                receiver
                    .file_written(bytes)
                    .map_err(|err| format!("确认落盘失败：{err}"))?;
                self.receive_offset = self.receive_offset.saturating_add(bytes as u32);
                /*
                 * 必须先 pump 排空 ZACK/WriteWire 解除 outgoing 阻塞，再调 ingest(&[])
                 * 继续消费同一分片里滞留在 pending_input 中的后续 ZCRCQ/ZCRCW 子包。
                 */
                self.pump_and_resume();
                Ok(self.take_result())
            }
            _ => Err("当前会话不是接收方向".to_string()),
        }
    }

    fn pump_and_resume(&mut self) {
        self.pump();
        if self.file_writes.is_empty() && self.read_request.is_none() && !self.done {
            self.ingest(&[]);
        }
    }

    pub fn abort(&mut self) -> ZmodemFeedResult {
        if let Some(machine) = self.machine.as_mut() {
            match machine {
                Machine::Receive(receiver) => receiver.abort(),
                Machine::Send(sender) => sender.abort(),
            }
        }
        self.pump();
        self.take_result()
    }

    pub fn timeout(&mut self) -> ZmodemFeedResult {
        /*
         * 部分实现（zmodem.js 等）收到末尾 ZCRCW 后不回 ZACK，只等 ZEOF；
         * lrzsz 会先回 ZACK。数据已全部提交却迟迟没有回执时，本地补一个
         * ZACK 让 sender 进入 ZEOF，避免双方互相等待。真实 rz 的 ACK 通常
         * 先到，这条兜底不会执行；若数据块丢失，接收端会先发 ZRPOS，
         * 仍走正常重传路径。
         */
        if let Some(ack) = self.timeout_ack() {
            if let Some(Machine::Send(sender)) = self.machine.as_mut() {
                let _ = sender.submit_wire(&ack);
            }
        }
        if let Some(machine) = self.machine.as_mut() {
            let result = match machine {
                Machine::Receive(receiver) => {
                    receiver.timeout();
                    Ok(())
                }
                Machine::Send(sender) => sender.timeout(),
            };
            if let Err(err) = result {
                self.fail(format!("ZMODEM 超时处理失败：{err}"));
            }
        }
        self.pump();
        self.take_result()
    }

    /**
     * 只有「实际读到过的最高偏移」到达文件末尾才允许本地补 ZACK。
     * 累计提交长度在续传/重传场景会偏离真实进度，不能拿它做判断。
     */
    pub(super) fn timeout_ack(&self) -> Option<Vec<u8>> {
        if matches!(self.role, Some(ZmodemRole::Send))
            && self.send_active
            && !self.finish_requested
            && self.read_request.is_none()
            && self.send_file_size > 0
            && self.send_high_water >= self.send_file_size
        {
            Some(encode_hex_header(3, self.send_file_size))
        } else {
            None
        }
    }

    pub fn close(&mut self) {
        self.done = true;
        self.machine = None;
        self.pending_input.clear();
        self.sniffer.flush_pending();
    }
}
