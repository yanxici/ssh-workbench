use zmodem2::{Action as ZAction, Event, Receiver as ZReceiver, Sender};

use super::codec::encode_hex_header;
use super::engine::Machine;
use super::{ZmodemEvent, ZmodemFeedResult, ZmodemFileInfo, ZmodemRole, ZmodemSession};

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
