use zmodem2::{Action as ZAction, FileInfo, Position, Sender as ZSender};

use super::codec::{hex_value, ZPAD};
use super::sniffer::Sniffer;
use super::{ZmodemEvent, ZmodemFeedResult, ZmodemRole, ZmodemSession};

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
fn hex_value_rejects_non_hex() {
    assert_eq!(hex_value(b'f'), Some(15));
    assert_eq!(hex_value(b'g'), None);
}
