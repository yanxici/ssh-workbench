use std::mem;

use zmodem2::{Action, Event, FileInfo, Position, Sender};

use crate::zmodem_rx::{RxAction, RxEvent, StreamReceiver};

use super::codec::decode_name;
use super::session::ZmodemSession;
use super::types::{
    ZmodemEvent, ZmodemFeedResult, ZmodemFileChunk, ZmodemFileInfo, ZmodemReadRequest, ZmodemRole,
};

pub(super) enum Machine {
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

impl ZmodemSession {
    pub(super) fn start_machine(&mut self, role: ZmodemRole) {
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

    pub(super) fn ingest(&mut self, input: &[u8]) {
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

    pub(super) fn pump(&mut self) {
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

    pub(super) fn maybe_start_send(&mut self) -> Result<(), String> {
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

    pub(super) fn fail(&mut self, message: String) {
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

    pub(super) fn take_result(&mut self) -> ZmodemFeedResult {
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
