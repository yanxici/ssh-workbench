use super::codec::encode_hex_header;
use super::{ZmodemEvent, ZmodemFeedResult, ZmodemRole, ZmodemSession};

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
