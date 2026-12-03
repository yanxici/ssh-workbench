//! ZMODEM 协议封装。
//!
//! 这里不碰 Node / Electron / napi，也不直接做文件 IO：
//! 上层把入站字节喂进来，拿走 `to_server`、待落盘块与读文件请求。
//! 真正的网络/磁盘读写由调用方完成，因此同一套状态机可以跑在
//! Electron 主进程、CLI 或未来的原生 UI 里。
//!
//! 底层帧编解码（HEX/BIN16/BIN32、CRC、ZDLE 转义、ZRPOS 重传）
//! 复用 `zmodem2` 的 caller-driven 实现；本模块负责我们自己的
//! 握手嗅探、确认/跳过、多文件队列和进度所需的元数据。

use std::borrow::Cow;
use std::mem;

use zmodem2::{Action, Event, FileInfo, Position, Sender};

use crate::zmodem_rx::{RxAction, RxEvent, StreamReceiver};

const ZPAD: u8 = b'*';
const ZDLE: u8 = 0x18;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ZmodemRole {
    Receive,
    Send,
}

impl ZmodemRole {
    pub fn as_str(self) -> &'static str {
        match self {
            ZmodemRole::Receive => "receive",
            ZmodemRole::Send => "send",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ZmodemFileInfo {
    /// 已解码的文件名。ZMODEM 线上是原始字节，UTF-8 失败时按 GB18030 解码。
    pub name: String,
    pub size: Option<u32>,
    pub modified: Option<u32>,
    pub mode: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct ZmodemFileChunk {
    pub offset: u32,
    pub data: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct ZmodemReadRequest {
    pub offset: u32,
    pub max_len: usize,
}

#[derive(Clone, Debug)]
pub enum ZmodemEvent {
    Offer(ZmodemFileInfo),
    FileCompleted,
    SessionCompleted,
    Aborted,
    Error(String),
}

#[derive(Default)]
pub struct ZmodemFeedResult {
    pub passthrough: Vec<u8>,
    pub to_server: Vec<u8>,
    pub file_writes: Vec<ZmodemFileChunk>,
    pub events: Vec<ZmodemEvent>,
    pub read_request: Option<ZmodemReadRequest>,
    pub direction: Option<ZmodemRole>,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Default)]
struct Sniffer {
    pending: Vec<u8>,
}

struct Detection {
    role: ZmodemRole,
    header: Vec<u8>,
}

impl Sniffer {
    /// 返回「可以原样送终端」的字节，以及可选的会话起点。
    ///
    /// 只有出现 `*` 且可能是 ZMODEM 头时才暂存极短尾部；
    /// 普通输出路径不保留任何字节，也不会跨帧累积。
    fn feed<'a>(&mut self, input: &'a [u8]) -> (Cow<'a, [u8]>, Option<Detection>) {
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

    fn flush_pending(&mut self) -> Vec<u8> {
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
fn encode_hex_header(frame: u8, count: u32) -> Vec<u8> {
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

enum Machine {
    Receive(Box<StreamReceiver>),
    Send(Box<Sender>),
}

enum Pumped {
    Wire(Vec<u8>, usize),
    File(Vec<u8>),
    Read(ZmodemReadRequest),
    Event(OwnedEvent),
    Idle,
}

enum OwnedEvent {
    Offer(ZmodemFileInfo),
    FileCompleted,
    SessionCompleted,
    Aborted,
}

impl From<RxEvent> for OwnedEvent {
    fn from(event: RxEvent) -> Self {
        match event {
            RxEvent::Offer(info) => OwnedEvent::Offer(info),
            RxEvent::FileCompleted => OwnedEvent::FileCompleted,
            RxEvent::SessionCompleted => OwnedEvent::SessionCompleted,
            RxEvent::Aborted => OwnedEvent::Aborted,
        }
    }
}

impl From<Event<'_>> for OwnedEvent {
    fn from(event: Event<'_>) -> Self {
        match event {
            Event::FileStarted(info) => OwnedEvent::Offer(ZmodemFileInfo {
                name: decode_name(info.name),
                size: info.size.map(Position::get),
                modified: info.modified,
                mode: info.mode,
            }),
            Event::FileCompleted => OwnedEvent::FileCompleted,
            Event::SessionCompleted => OwnedEvent::SessionCompleted,
            Event::Aborted => OwnedEvent::Aborted,
            _ => OwnedEvent::FileCompleted,
        }
    }
}

pub struct ZmodemSession {
    sniffer: Sniffer,
    machine: Option<Machine>,
    role: Option<ZmodemRole>,
    manual_receive: bool,
    offer_pending: bool,
    receive_offset: u32,
    receive_index: u32,
    send_files: Vec<ZmodemFileInfo>,
    send_index: usize,
    send_active: bool,
    send_file_size: u32,
    /** 已从本地文件真正读到的最高偏移（含重传跳过的空洞） */
    send_high_water: u32,
    /** 当前 ReadFile 请求的起点；submit_file 用它还原本块的偏移 */
    send_request_offset: Option<u32>,
    finish_requested: bool,
    pending_input: Vec<u8>,
    passthrough: Vec<u8>,
    to_server: Vec<u8>,
    file_writes: Vec<ZmodemFileChunk>,
    events: Vec<ZmodemEvent>,
    read_request: Option<ZmodemReadRequest>,
    done: bool,
    error: Option<String>,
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
    fn timeout_ack(&self) -> Option<Vec<u8>> {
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

    fn start_machine(&mut self, role: ZmodemRole) {
        let machine = match role {
            ZmodemRole::Receive => {
                Machine::Receive(Box::new(StreamReceiver::new(self.manual_receive)))
            }
            ZmodemRole::Send => {
                let mut sender = match Sender::new() {
                    Ok(sender) => sender,
                    Err(err) => {
                        self.fail(format!("创建发送会话失败：{err}"));
                        return;
                    }
                };
                /*
                 * 远端 rz 已经先发了 ZRINIT，我们是应答方；Sender::new 自带的
                 * 开场 ZRQINIT 会让对端误以为又开了一轮握手，直接丢弃。
                 */
                if let Action::WriteWire(bytes) = sender.poll() {
                    let n = bytes.len();
                    sender.wire_written(n);
                }
                // SSH/TCP 是可靠有序链路；非停等窗口能去掉大文件传输里
                // 每个 1KB 子包一次往返的主要成本。
                sender.set_streaming_window(usize::MAX);
                Machine::Send(Box::new(sender))
            }
        };
        self.machine = Some(machine);
    }

    fn ingest(&mut self, input: &[u8]) {
        if self.done {
            return;
        }
        self.pending_input.extend_from_slice(input);
        loop {
            if self.pending_input.is_empty() || self.done {
                break;
            }
            let consumed = match self.machine.as_mut() {
                Some(Machine::Receive(receiver)) => receiver.submit_wire(&self.pending_input),
                Some(Machine::Send(sender)) => sender
                    .submit_wire(&self.pending_input)
                    .map_err(|err| err.to_string()),
                None => break,
            };
            match consumed {
                Ok(0) => break,
                Ok(n) => {
                    self.pending_input.drain(..n);
                    self.pump();
                }
                Err(err) => {
                    self.fail(format!("ZMODEM 协议错误：{err}"));
                    break;
                }
            }
        }
    }

    fn pump(&mut self) {
        if self.done {
            return;
        }
        loop {
            let mut progressed = false;
            while let Some(action) = self.next_pump_action() {
                match action {
                    Pumped::Wire(bytes, len) => {
                        self.to_server.extend_from_slice(&bytes);
                        if let Some(machine) = self.machine.as_mut() {
                            match machine {
                                Machine::Receive(receiver) => receiver.wire_written(len),
                                Machine::Send(sender) => sender.wire_written(len),
                            }
                        }
                        progressed = true;
                    }
                    Pumped::File(data) => {
                        let len = data.len() as u32;
                        self.file_writes.push(ZmodemFileChunk {
                            offset: self.receive_offset,
                            data,
                        });
                        // 等上层真正落盘后再调 file_written()，期间不继续 poll，
                        // 避免同一块数据被重复投递或后一块越过前一块。
                        let _ = len;
                        break;
                    }
                    Pumped::Read(request) => {
                        self.send_request_offset = Some(request.offset);
                        self.read_request = Some(request);
                        break;
                    }
                    Pumped::Event(event) => {
                        self.handle_event(event);
                        progressed = true;
                        if self.done {
                            break;
                        }
                    }
                    Pumped::Idle => break,
                }
            }
            /*
             * finish()/start_file() 只负责把 ZFIN/ZFILE 排进 sender 队列，
             * 本身不会产出到 to_server。如果这里不继续 poll，发送方向会在
             * 「文件已发完、对方在等 ZFIN」时静默停住。
             */
            let was_active = self.send_active;
            let was_finished = self.finish_requested;
            if let Err(err) = self.maybe_start_send() {
                self.fail(err);
                return;
            }
            let send_state_changed =
                self.send_active != was_active || self.finish_requested != was_finished;
            if !progressed && !send_state_changed {
                break;
            }
        }
    }

    fn next_pump_action(&mut self) -> Option<Pumped> {
        let receive_offset = self.receive_offset;
        match self.machine.as_mut()? {
            Machine::Receive(receiver) => Some(pump_receiver(receiver, receive_offset)),
            Machine::Send(sender) => Some(pump_sender(sender)),
        }
    }

    fn maybe_start_send(&mut self) -> Result<(), String> {
        if !matches!(self.role, Some(ZmodemRole::Send)) || self.done || self.send_active {
            return Ok(());
        }
        if self.send_index >= self.send_files.len() {
            /*
             * 还没调用 start_send 时 send_files 为空，这里绝不能 finish：
             * 主进程要等用户选完文件、远端 rz 还在等 ZFILE 时才开始发送。
             * 提前发 ZFIN 会让对端直接结束会话，表现为「点了发送却什么都没发」。
             */
            if !self.send_files.is_empty() && !self.finish_requested {
                if let Some(Machine::Send(sender)) = self.machine.as_mut() {
                    match sender.finish() {
                        Ok(()) => self.finish_requested = true,
                        Err(zmodem2::Error::InvalidState | zmodem2::Error::Backpressure) => {}
                        Err(err) => return Err(format!("结束发送会话失败：{err}")),
                    }
                }
            }
            return Ok(());
        }

        let info = &self.send_files[self.send_index];
        let Some(size) = info.size else {
            return Err("ZMODEM 发送要求文件大小已知".to_string());
        };
        let name = info.name.as_bytes();
        let file_info = FileInfo::new(name, Some(Position::new(size)));
        let file_info = file_info.with_mode(info.mode.unwrap_or(0o100_644));
        if let Some(Machine::Send(sender)) = self.machine.as_mut() {
            match sender.start_file(file_info) {
                Ok(()) => {
                    self.send_active = true;
                    self.send_file_size = size;
                    self.send_high_water = 0;
                    self.send_request_offset = None;
                }
                Err(zmodem2::Error::InvalidState | zmodem2::Error::Backpressure) => {}
                Err(err) => return Err(format!("开始发送文件失败：{err}")),
            }
        }
        Ok(())
    }

    fn handle_event(&mut self, event: OwnedEvent) {
        match event {
            OwnedEvent::Offer(info) => {
                self.receive_index = self.receive_index.saturating_add(1);
                self.offer_pending = true;
                self.events.push(ZmodemEvent::Offer(info));
            }
            OwnedEvent::FileCompleted => {
                self.receive_offset = 0;
                if matches!(self.role, Some(ZmodemRole::Send)) {
                    self.send_index = self.send_index.saturating_add(1);
                    self.send_active = false;
                }
                self.events.push(ZmodemEvent::FileCompleted);
            }
            OwnedEvent::SessionCompleted => {
                self.done = true;
                self.events.push(ZmodemEvent::SessionCompleted);
            }
            OwnedEvent::Aborted => {
                self.done = true;
                self.events.push(ZmodemEvent::Aborted);
            }
        }
    }

    fn fail(&mut self, message: String) {
        if self.error.is_none() {
            self.error = Some(message.clone());
            self.events.push(ZmodemEvent::Error(message));
        }
        self.done = true;
        if let Some(machine) = self.machine.as_mut() {
            match machine {
                Machine::Receive(receiver) => {
                    receiver.abort();
                    if let RxAction::WriteWire(bytes) = receiver.poll() {
                        self.to_server.extend_from_slice(bytes);
                    }
                }
                Machine::Send(sender) => {
                    sender.abort();
                    if let Action::WriteWire(bytes) = sender.poll() {
                        self.to_server.extend_from_slice(bytes);
                    }
                }
            }
        }
    }

    fn take_result(&mut self) -> ZmodemFeedResult {
        ZmodemFeedResult {
            passthrough: mem::take(&mut self.passthrough),
            to_server: mem::take(&mut self.to_server),
            file_writes: mem::take(&mut self.file_writes),
            events: mem::take(&mut self.events),
            read_request: self.read_request.take(),
            direction: self.role,
            done: self.done,
            error: self.error.clone(),
        }
    }
}

fn pump_receiver(receiver: &mut StreamReceiver, receive_offset: u32) -> Pumped {
    match receiver.poll() {
        RxAction::WriteWire(bytes) => Pumped::Wire(bytes.to_vec(), bytes.len()),
        RxAction::WriteFile(bytes) => {
            let owned = bytes.to_vec();
            let _ = receive_offset;
            Pumped::File(owned)
        }
        RxAction::Event(event) => Pumped::Event(event.into()),
        RxAction::Idle => Pumped::Idle,
    }
}

fn pump_sender(sender: &mut Sender) -> Pumped {
    match sender.poll() {
        Action::WriteWire(bytes) => Pumped::Wire(bytes.to_vec(), bytes.len()),
        Action::ReadFile { offset, max_len } => Pumped::Read(ZmodemReadRequest {
            offset: offset.get(),
            max_len,
        }),
        Action::Event(event) => Pumped::Event(event.into()),
        Action::Idle => Pumped::Idle,
        _ => Pumped::Idle,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zmodem2::{Action as ZAction, Receiver as ZReceiver, Sender as ZSender};

    fn drain_peer_sender(
        sender: &mut ZSender,
        file_data: &[u8],
        wire_to_session: &mut Vec<u8>,
    ) -> bool {
        loop {
            match sender.poll() {
                ZAction::WriteWire(bytes) => {
                    let n = bytes.len();
                    wire_to_session.extend_from_slice(bytes);
                    sender.wire_written(n);
                }
                ZAction::ReadFile { offset, max_len } => {
                    let start = offset.get() as usize;
                    let end = (start + max_len).min(file_data.len());
                    if start >= end || sender.submit_file(&file_data[start..end]).is_err() {
                        return false;
                    }
                }
                ZAction::Idle => return true,
                ZAction::Event(_) => {}
                _ => return true,
            }
        }
    }

    fn drive_peer_sender(
        sender: &mut ZSender,
        input: &[u8],
        file_data: &[u8],
        wire_to_session: &mut Vec<u8>,
    ) -> bool {
        let mut offset = 0usize;
        while offset < input.len() {
            match sender.submit_wire(&input[offset..]) {
                Ok(0) => break,
                Ok(n) => offset += n,
                Err(_) => return false,
            }
            if !drain_peer_sender(sender, file_data, wire_to_session) {
                return false;
            }
        }
        drain_peer_sender(sender, file_data, wire_to_session)
    }

    fn drain_peer_receiver(
        receiver: &mut ZReceiver,
        received: &mut Vec<u8>,
        wire_to_session: &mut Vec<u8>,
        completed: &mut bool,
    ) -> bool {
        loop {
            match receiver.poll() {
                ZAction::WriteWire(bytes) => {
                    let n = bytes.len();
                    wire_to_session.extend_from_slice(bytes);
                    receiver.wire_written(n);
                }
                ZAction::WriteFile(bytes) => {
                    let n = bytes.len();
                    received.extend_from_slice(bytes);
                    let _ = receiver.file_written(n);
                }
                ZAction::Event(event) => {
                    if matches!(event, Event::SessionCompleted) {
                        *completed = true;
                    }
                }
                ZAction::Idle => return true,
                _ => return true,
            }
        }
    }

    fn drive_peer_receiver(
        receiver: &mut ZReceiver,
        input: &[u8],
        received: &mut Vec<u8>,
        wire_to_session: &mut Vec<u8>,
        completed: &mut bool,
    ) -> bool {
        let mut offset = 0usize;
        while offset < input.len() {
            match receiver.submit_wire(&input[offset..]) {
                Ok(0) => break,
                Ok(n) => offset += n,
                Err(_) => return false,
            }
            if !drain_peer_receiver(receiver, received, wire_to_session, completed) {
                return false;
            }
        }
        drain_peer_receiver(receiver, received, wire_to_session, completed)
    }

    fn merge(into: &mut ZmodemFeedResult, from: ZmodemFeedResult) {
        into.to_server.extend_from_slice(&from.to_server);
        into.file_writes.extend(from.file_writes);
        into.events.extend(from.events);
        into.done |= from.done;
    }

    fn drive_receive(
        session: &mut ZmodemSession,
        peer: &mut ZSender,
        data: &[u8],
        accept: bool,
        received: &mut Vec<u8>,
    ) -> (bool, bool) {
        let mut incoming = Vec::new();
        assert!(drive_peer_sender(peer, &[], data, &mut incoming));
        let mut offer_seen = false;
        let mut finished = false;

        for _ in 0..100_000 {
            let mut result = session.feed(&incoming);
            incoming.clear();
            loop {
                let mut progressed = false;
                let events = std::mem::take(&mut result.events);
                for event in events {
                    match event {
                        ZmodemEvent::Offer(_) => {
                            offer_seen = true;
                            let next = if accept {
                                session.accept_receive(0).unwrap()
                            } else {
                                session.skip_receive().unwrap()
                            };
                            merge(&mut result, next);
                            progressed = true;
                        }
                        ZmodemEvent::SessionCompleted => {
                            finished = true;
                            progressed = true;
                        }
                        ZmodemEvent::Error(err) => panic!("unexpected zmodem error: {err}"),
                        _ => progressed = true,
                    }
                }
                let chunks = std::mem::take(&mut result.file_writes);
                for chunk in chunks {
                    if accept {
                        assert_eq!(chunk.offset as usize, received.len());
                        received.extend_from_slice(&chunk.data);
                    }
                    let next = session.file_written(chunk.data.len()).unwrap();
                    merge(&mut result, next);
                    progressed = true;
                }
                if !progressed {
                    break;
                }
            }

            if !result.to_server.is_empty() {
                let outgoing = std::mem::take(&mut result.to_server);
                assert!(drive_peer_sender(peer, &outgoing, data, &mut incoming));
            }
            if result.done && incoming.is_empty() {
                break;
            }
            if incoming.is_empty() {
                assert!(drive_peer_sender(peer, &[], data, &mut incoming));
            }
            if incoming.is_empty() {
                break;
            }
        }
        (offer_seen, finished)
    }

    #[test]
    fn sniffer_passes_plain_text_and_reassembles_split_header() {
        let mut sniffer = Sniffer::default();
        let (pass, detection) = sniffer.feed(b"hello\r\n");
        assert_eq!(pass.as_ref(), b"hello\r\n");
        assert!(detection.is_none());

        let (pass, detection) = sniffer.feed(b"**\x18B0");
        assert!(pass.is_empty());
        assert!(detection.is_none());
        let (pass, detection) = sniffer.feed(b"0");
        assert!(pass.is_empty());
        let detection = detection.expect("ZRQINIT should be detected");
        assert_eq!(detection.role, ZmodemRole::Receive);
        assert_eq!(&detection.header[..4], b"**\x18B");
    }

    #[test]
    fn sniffer_does_not_swallow_plain_star() {
        let mut sniffer = Sniffer::default();
        let (pass, detection) = sniffer.feed(b"100 * 2");
        assert_eq!(pass.as_ref(), b"100 * 2");
        assert!(detection.is_none());
    }

    #[test]
    fn sniffer_passes_long_star_run_and_holds_only_two() {
        let mut sniffer = Sniffer::default();
        let line = vec![ZPAD; 100];
        let (pass, detection) = sniffer.feed(&line);
        assert!(detection.is_none());
        assert_eq!(pass.as_ref(), &line[..98]);
        assert_eq!(sniffer.pending, vec![ZPAD, ZPAD]);

        // 下一帧不是帧头：扣住的两个星号必须原样还回去，不能吞掉。
        let (pass, detection) = sniffer.feed(b"plain\r\n");
        assert!(detection.is_none());
        assert_eq!(pass.as_ref(), b"**plain\r\n");
        assert!(sniffer.pending.is_empty());
    }

    #[test]
    fn session_returns_held_tail_when_header_is_rejected() {
        let mut session = ZmodemSession::new(true);
        let first = session.feed(b"tail*");
        assert_eq!(first.passthrough, b"tail");
        assert!(first.direction.is_none());

        let second = session.feed(b" not a header");
        assert_eq!(second.passthrough, b"* not a header");
        assert!(second.direction.is_none());
        assert!(second.error.is_none());
    }

    #[test]
    fn receive_one_file_from_zmodem2_sender() {
        let mut sender = ZSender::new().unwrap();
        sender.set_streaming_window(usize::MAX);
        let data = b"hello zmodem\r\n".repeat(200);
        sender
            .start_file(
                FileInfo::new(b"sample.txt", Some(Position::new(data.len() as u32)))
                    .with_mode(0o100_644),
            )
            .unwrap();
        sender.finish().unwrap();

        let mut session = ZmodemSession::new(true);
        let mut received = Vec::new();
        let (accepted, finished) = drive_receive(&mut session, &mut sender, &data, true, &mut received);
        assert!(accepted);
        assert!(finished);
        assert_eq!(received, data);
    }

    #[test]
    fn receive_can_skip_offer() {
        let mut sender = ZSender::new().unwrap();
        sender
            .start_file(FileInfo::new(b"skip.bin", Some(Position::new(4))))
            .unwrap();
        sender.finish().unwrap();

        let mut session = ZmodemSession::new(true);
        let mut received = Vec::new();
        let (offer_seen, _) = drive_receive(&mut session, &mut sender, b"", false, &mut received);
        assert!(offer_seen);
        assert!(received.is_empty());
    }

    #[test]
    fn send_one_file_to_zmodem2_receiver() {
        let data = b"zmodem send payload\r\n".repeat(300);
        let mut peer = ZReceiver::with_flow_control(0, true).unwrap();
        let mut to_session = Vec::new();
        let mut received = Vec::new();
        let mut peer_done = false;
        assert!(drive_peer_receiver(
            &mut peer,
            &[],
            &mut received,
            &mut to_session,
            &mut peer_done
        ));
        assert!(!to_session.is_empty(), "peer receiver should queue ZRINIT");

        let mut session = ZmodemSession::new(true);
        let mut result = session.feed(&to_session);
        assert_eq!(result.direction, Some(ZmodemRole::Send));
        to_session.clear();
        let mut to_peer = std::mem::take(&mut result.to_server);

        let mut session_done = false;
        let files = vec![ZmodemFileInfo {
            name: "send.bin".to_string(),
            size: Some(data.len() as u32),
            modified: None,
            mode: Some(0o100_644),
        }];
        let started = session.start_send(files).unwrap();
        to_peer.extend_from_slice(&started.to_server);

        for _ in 0..100_000 {
            if !to_peer.is_empty() {
                let input = std::mem::take(&mut to_peer);
                assert!(drive_peer_receiver(
                    &mut peer,
                    &input,
                    &mut received,
                    &mut to_session,
                    &mut peer_done
                ));
            }

            // 连续 ReadFile 请求可能在同一轮里链式出现，必须一路喂到 Idle。
            result = if to_session.is_empty() {
                ZmodemFeedResult::default()
            } else {
                session.feed(&std::mem::take(&mut to_session))
            };
            loop {
                to_peer.extend_from_slice(&result.to_server);
                if result
                    .events
                    .iter()
                    .any(|event| matches!(event, ZmodemEvent::SessionCompleted))
                {
                    session_done = true;
                }
                let Some(request) = result.read_request.take() else {
                    break;
                };
                let start = request.offset as usize;
                let end = (start + request.max_len).min(data.len());
                assert!(start < end, "sender requested data past EOF");
                result = session.submit_file(&data[start..end]).unwrap();
            }
            if session_done && to_peer.is_empty() && to_session.is_empty() {
                break;
            }
        }

        assert!(session_done, "sender session should complete");
        assert_eq!(received, data);
    }

    #[test]
    fn send_zero_byte_file_does_not_request_data() {
        let mut peer = ZReceiver::with_flow_control(0, true).unwrap();
        let mut to_session = Vec::new();
        let mut received = Vec::new();
        let mut peer_done = false;
        assert!(drive_peer_receiver(
            &mut peer,
            &[],
            &mut received,
            &mut to_session,
            &mut peer_done
        ));

        let mut session = ZmodemSession::new(true);
        let mut result = session.feed(&to_session);
        assert_eq!(result.direction, Some(ZmodemRole::Send));
        to_session.clear();
        let mut to_peer = std::mem::take(&mut result.to_server);

        let mut session_done = false;
        let started = session
            .start_send(vec![ZmodemFileInfo {
                name: "empty.txt".to_string(),
                size: Some(0),
                modified: None,
                mode: Some(0o100_644),
            }])
            .unwrap();
        to_peer.extend_from_slice(&started.to_server);

        for _ in 0..10_000 {
            if !to_peer.is_empty() {
                let input = std::mem::take(&mut to_peer);
                assert!(drive_peer_receiver(
                    &mut peer,
                    &input,
                    &mut received,
                    &mut to_session,
                    &mut peer_done
                ));
            }
            result = if to_session.is_empty() {
                ZmodemFeedResult::default()
            } else {
                session.feed(&std::mem::take(&mut to_session))
            };
            assert!(
                result.read_request.is_none(),
                "0 字节文件不应触发 ReadFile"
            );
            to_peer.extend_from_slice(&result.to_server);
            if result
                .events
                .iter()
                .any(|event| matches!(event, ZmodemEvent::SessionCompleted))
            {
                session_done = true;
            }
            if session_done && to_peer.is_empty() && to_session.is_empty() {
                break;
            }
        }

        assert!(session_done, "0 字节文件发送会话应正常结束");
        assert!(received.is_empty());
    }

    #[test]
    fn timeout_synthesizes_zack_with_file_size_not_submitted_sum() {
        let mut session = ZmodemSession::new(true);
        session.role = Some(ZmodemRole::Send);
        session.machine = Some(Machine::Send(Box::new(Sender::new().unwrap())));
        session.send_active = true;
        session.send_file_size = 4096;
        /*
         * 模拟 ZRPOS 从 3072 续传后只读到 1024 字节：累计提交长度会和
         * 文件大小无关，只有 high water = 3072 + 1024 才代表到达末尾。
         */
        session.send_high_water = 3072 + 1024;

        let ack = session.timeout_ack().expect("应到达末尾并合成 ZACK");
        assert_eq!(ack, encode_hex_header(3, 4096));

        // 只读到 3072 时不能提前伪造 ZACK。
        session.send_high_water = 3072;
        assert!(session.timeout_ack().is_none());

        // 丢包重传会把提交长度累加到超过文件大小，但 high water 不再增长。
        session.send_high_water = 4096;
        assert_eq!(
            session.timeout_ack().expect("high water 到达末尾"),
            encode_hex_header(3, 4096)
        );
    }

    #[test]
    fn send_all_byte_values_to_zmodem2_receiver() {
        let data: Vec<u8> = (0..=255u8).cycle().take(4096).collect();
        let mut peer = ZReceiver::with_flow_control(0, true).unwrap();
        let mut to_session = Vec::new();
        let mut received = Vec::new();
        let mut peer_done = false;
        assert!(drive_peer_receiver(
            &mut peer,
            &[],
            &mut received,
            &mut to_session,
            &mut peer_done
        ));

        let mut session = ZmodemSession::new(true);
        let mut result = session.feed(&to_session);
        assert_eq!(result.direction, Some(ZmodemRole::Send));
        to_session.clear();
        let mut to_peer = std::mem::take(&mut result.to_server);
        let mut session_done = false;
        let started = session
            .start_send(vec![ZmodemFileInfo {
                name: "all.bin".to_string(),
                size: Some(data.len() as u32),
                modified: None,
                mode: Some(0o100_644),
            }])
            .unwrap();
        to_peer.extend_from_slice(&started.to_server);

        for _ in 0..100_000 {
            if !to_peer.is_empty() {
                let input = std::mem::take(&mut to_peer);
                assert!(drive_peer_receiver(
                    &mut peer,
                    &input,
                    &mut received,
                    &mut to_session,
                    &mut peer_done
                ));
            }
            result = if to_session.is_empty() {
                ZmodemFeedResult::default()
            } else {
                session.feed(&std::mem::take(&mut to_session))
            };
            loop {
                to_peer.extend_from_slice(&result.to_server);
                if result
                    .events
                    .iter()
                    .any(|event| matches!(event, ZmodemEvent::SessionCompleted))
                {
                    session_done = true;
                }
                let Some(request) = result.read_request.take() else {
                    break;
                };
                let start = request.offset as usize;
                let end = (start + request.max_len).min(data.len());
                result = session.submit_file(&data[start..end]).unwrap();
            }
            if session_done && to_peer.is_empty() && to_session.is_empty() {
                break;
            }
        }

        assert!(session_done, "sender session should complete");
        assert_eq!(received, data);
    }

    #[test]
    fn abort_emits_cancel_sequence() {
        let mut session = ZmodemSession::new(true);
        let mut result = session.feed(b"**\x18B00\r\n");
        assert_eq!(result.direction, Some(ZmodemRole::Receive));
        result.to_server.clear();
        let aborted = session.abort();
        let text = String::from_utf8_lossy(&aborted.to_server);
        assert!(text.contains('\u{18}'));
        assert!(aborted.done);
    }

    #[test]
    fn hex_value_rejects_non_hex() {
        assert_eq!(hex_value(b'f'), Some(15));
        assert_eq!(hex_value(b'g'), None);
    }

    fn encode_subpacket16(payload: &[u8], frame_end: u8) -> Vec<u8> {
        let mut crc = 0u16;
        let update_crc = |crc: &mut u16, byte: u8| {
            *crc ^= u16::from(byte) << 8;
            for _ in 0..8 {
                *crc = if *crc & 0x8000 != 0 {
                    (*crc << 1) ^ 0x1021
                } else {
                    *crc << 1
                };
            }
        };
        let push_escaped = |out: &mut Vec<u8>, byte: u8| match byte {
            0x7f => {
                out.push(0x18);
                out.push(0x6c);
            }
            0xff => {
                out.push(0x18);
                out.push(0x6d);
            }
            0x10 | 0x11 | 0x13 | 0x18 | 0x90 | 0x91 | 0x93 => {
                out.push(0x18);
                out.push(byte ^ 0x40);
            }
            _ => out.push(byte),
        };
        let mut out = Vec::with_capacity(payload.len() + 16);
        for &byte in payload {
            update_crc(&mut crc, byte);
            push_escaped(&mut out, byte);
        }
        out.push(0x18);
        out.push(frame_end);
        update_crc(&mut crc, frame_end);
        for byte in crc.to_be_bytes() {
            push_escaped(&mut out, byte);
        }
        out
    }

    #[test]
    fn receive_zhex_zfile_and_8k_zdata_subpackets() {
        let payload: Vec<u8> = (0..16384).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
        let mut meta = Vec::new();
        meta.extend_from_slice(b"big.bin\0");
        meta.extend_from_slice(format!("{} 0 100644 0", payload.len()).as_bytes());

        let mut zrq = encode_hex_header(0, 0);
        zrq.push(0x11);

        let mut zfile = encode_hex_header(4, 0);
        zfile.push(0x11);
        zfile.extend_from_slice(&encode_subpacket16(&meta, b'k'));

        let mut zdata = encode_hex_header(10, 0);
        zdata.push(0x11);
        zdata.extend_from_slice(&encode_subpacket16(&payload[..8192], b'j'));
        zdata.extend_from_slice(&encode_subpacket16(&payload[8192..], b'k'));

        let zeof = encode_hex_header(11, payload.len() as u32);
        let zfin = encode_hex_header(8, 0);

        for chunk_size in [1usize, 4096usize] {
            let mut session = ZmodemSession::new(true);
            let mut received = Vec::new();
            let mut completed = false;

            let drain_writes = |sess: &mut ZmodemSession, res: ZmodemFeedResult, out: &mut Vec<u8>| {
                let mut cur = res;
                loop {
                    if cur.file_writes.is_empty() {
                        return cur;
                    }
                    let mut written = 0usize;
                    for chunk in cur.file_writes {
                        assert_eq!(chunk.offset as usize, out.len());
                        out.extend_from_slice(&chunk.data);
                        written += chunk.data.len();
                    }
                    cur = sess.file_written(written).unwrap();
                }
            };

            let feed_chunked =
                |sess: &mut ZmodemSession, bytes: &[u8], out: &mut Vec<u8>, done_flag: &mut bool| {
                    for part in bytes.chunks(chunk_size) {
                        let r = sess.feed(part);
                        assert!(r.error.is_none(), "unexpected error: {:?}", r.error);
                        let r = drain_writes(sess, r, out);
                        if r.events
                            .iter()
                            .any(|e| matches!(e, ZmodemEvent::SessionCompleted))
                        {
                            *done_flag = true;
                        }
                    }
                };

            let r0 = session.feed(&zrq);
            assert_eq!(r0.direction, Some(ZmodemRole::Receive));
            feed_chunked(&mut session, &zfile, &mut received, &mut completed);
            let acc = session.accept_receive(0).unwrap();
            assert!(!acc.to_server.is_empty());
            feed_chunked(&mut session, &zdata, &mut received, &mut completed);
            feed_chunked(&mut session, &zeof, &mut received, &mut completed);
            feed_chunked(&mut session, &zfin, &mut received, &mut completed);

            assert!(completed, "chunk_size={chunk_size} should complete");
            assert_eq!(received, payload);
        }
    }

    #[test]
    fn receive_corrupt_subpacket_recovers_via_zrpos() {
        let mut session = ZmodemSession::new(false);
        let zrq = encode_hex_header(0, 0);
        assert_eq!(session.feed(&zrq).direction, Some(ZmodemRole::Receive));

        let mut zfile = encode_hex_header(4, 0);
        zfile.push(0x11);
        zfile.extend_from_slice(&encode_subpacket16(b"retry.bin\x004 0 100644 0", b'k'));
        let r = session.feed(&zfile);
        assert!(r.error.is_none(), "zfile error: {:?}", r.error);

        let mut bad_zdata = encode_hex_header(10, 0);
        bad_zdata.push(0x11);
        let mut sub = encode_subpacket16(b"abcd", b'k');
        let last = sub.len() - 1;
        sub[last] ^= 0xff;
        bad_zdata.extend_from_slice(&sub);
        let r_bad = session.feed(&bad_zdata);
        assert!(r_bad.error.is_none(), "corrupt subpacket should recover, not fail");
        assert!(
            String::from_utf8_lossy(&r_bad.to_server).contains("**\x18B09"),
            "should emit ZRPOS on corrupt subpacket"
        );

        let mut good_zdata = encode_hex_header(10, 0);
        good_zdata.push(0x11);
        good_zdata.extend_from_slice(&encode_subpacket16(b"abcd", b'k'));
        let r_good = session.feed(&good_zdata);
        assert_eq!(r_good.file_writes.len(), 1);
        assert_eq!(r_good.file_writes[0].data, b"abcd");
        session.file_written(4).unwrap();

        let zeof = encode_hex_header(11, 4);
        assert!(session
            .feed(&zeof)
            .events
            .iter()
            .any(|e| matches!(e, ZmodemEvent::FileCompleted)));
    }

    #[test]
    fn receive_five_can_aborts_session() {
        let mut session = ZmodemSession::new(true);
        session.feed(b"**\x18B00000000000000\r\n");
        let r = session.feed(b"\x18\x18\x18\x18\x18");
        assert!(r.done);
        assert!(r
            .events
            .iter()
            .any(|e| matches!(e, ZmodemEvent::Aborted)));
    }

    #[test]
    fn receive_multiple_zcrcq_subpackets_and_zeof_in_single_feed() {
        let payload: Vec<u8> = (0..16384).map(|i| ((i * 17 + 3) & 0xff) as u8).collect();
        let mut session = ZmodemSession::new(false);
        let zrq = encode_hex_header(0, 0);
        assert_eq!(session.feed(&zrq).direction, Some(ZmodemRole::Receive));

        let mut zfile = encode_hex_header(4, 0);
        zfile.push(0x11);
        zfile.extend_from_slice(&encode_subpacket16(b"multi.bin\x0016384 0 100644 0", b'k'));
        assert!(session.feed(&zfile).error.is_none());

        // 把两段 8192 字节子包（ZCRCQ 续包 + ZCRCE 结帧）与 ZEOF 拼成一次 feed 投喂，只靠 file_written 排空。
        let mut batch = encode_hex_header(10, 0);
        batch.push(0x11);
        batch.extend_from_slice(&encode_subpacket16(&payload[..8192], b'j'));
        batch.extend_from_slice(&encode_subpacket16(&payload[8192..], b'h'));
        batch.extend_from_slice(&encode_hex_header(11, payload.len() as u32));

        let mut cur = session.feed(&batch);
        let mut received = Vec::new();
        let mut completed = false;
        loop {
            if cur
                .events
                .iter()
                .any(|e| matches!(e, ZmodemEvent::FileCompleted))
            {
                completed = true;
            }
            if cur.file_writes.is_empty() {
                break;
            }
            let mut n = 0usize;
            for chunk in cur.file_writes {
                assert_eq!(chunk.offset as usize, received.len());
                received.extend_from_slice(&chunk.data);
                n += chunk.data.len();
            }
            cur = session.file_written(n).unwrap();
        }
        assert!(completed, "单次投喂内的多段 ZCRCQ + ZEOF 应靠 file_written 完全排空");
        assert_eq!(received, payload);
    }
}
