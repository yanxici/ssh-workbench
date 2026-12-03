//! 增量 gzip 解压。
//!
//! 远端 `gzip -1 -c` 的输出按网络分块到达，块边界会切在 gzip 头、deflate
//! 数据或尾部的任意字节上。这里用 `flate2` 的写入式解码器逐块喂入，并把
//! 解压结果写到带硬上限的 sink：一旦超过上限立即停止，绝不先解出完整文件
//! 再判断大小。
//!
//! `flate2` 的 `GzDecoder::finish` 已经会校验 CRC32 / ISIZE；这里额外保留
//! 最后 8 字节原始输入做一次独立复核，主要防两类历史坑：
//! - 某些旧版本/分支的 write 解码器在尾部被截断时只读到部分 trailer 就返回
//!   `Ok`，表现为「文件看起来完整，最后几行却丢了」；
//! - 流结束后还跟着 garbage 时，不能让垃圾字节悄悄混进下一次读取。

use std::io::{self, Write};

use crc32fast::Hasher;
use flate2::write::GzDecoder;

const GZIP_TRAILER_LEN: usize = 8;
/// gzip 最小合法长度：10 字节头 + 2 字节空 deflate 块 + 8 字节尾。
const GZIP_MIN_LEN: usize = 20;
pub const GZIP_LIMIT_MESSAGE: &str = "解压后文件超过上限";
pub const GZIP_CORRUPT_MESSAGE: &str = "gzip 数据校验失败（CRC 或长度不匹配）";

struct CappedSink {
    out: Vec<u8>,
    total: usize,
    max: usize,
    crc: Hasher,
    cap_exceeded: bool,
}

impl CappedSink {
    fn new(max: usize) -> Self {
        Self {
            out: Vec::new(),
            total: 0,
            max,
            crc: Hasher::new(),
            cap_exceeded: false,
        }
    }

    fn take_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.out)
    }
}

impl Write for CappedSink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        /*
         * 先判断再扩容：Vec 的 grow 是按整段 buf 来的，如果先 extend 再检查，
         * 一个 40MB 的压缩炸弹会在报错前就占满内存。flate2 内部按 32KB 输出，
         * 所以这里提前拒绝的代价最多是「上限 + 32KB」。
         */
        if self.total.saturating_add(buf.len()) > self.max {
            self.cap_exceeded = true;
            return Err(io::Error::other(GZIP_LIMIT_MESSAGE));
        }
        self.out.extend_from_slice(buf);
        self.crc.update(buf);
        self.total += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub struct GzipStreamDecoder {
    decoder: Option<GzDecoder<CappedSink>>,
    max_output_bytes: usize,
    compressed_total: u64,
    /// 最近 8 字节原始输入，用作独立 trailer 复核。
    tail: Vec<u8>,
    trailing_bytes: u64,
    finished: bool,
    /// write() 首次失败后锁存的错误；后续 write()/finish() 必须继续报同一个错。
    failure: Option<String>,
}

impl GzipStreamDecoder {
    pub fn new(max_output_bytes: usize) -> Self {
        Self {
            decoder: Some(GzDecoder::new(CappedSink::new(max_output_bytes))),
            max_output_bytes,
            compressed_total: 0,
            tail: Vec::with_capacity(GZIP_TRAILER_LEN),
            trailing_bytes: 0,
            finished: false,
            failure: None,
        }
    }

    pub fn max_output_bytes(&self) -> usize {
        self.max_output_bytes
    }

    /// 喂入任意边界的压缩字节，返回本批新解出的明文。
    pub fn write(&mut self, chunk: &[u8]) -> Result<Vec<u8>, String> {
        if let Some(message) = self.failure.as_ref() {
            return Err(message.clone());
        }
        if self.finished {
            return Err("gzip 解码器已结束".to_string());
        }
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        self.record_input(chunk);

        let decoder = self
            .decoder
            .as_mut()
            .ok_or_else(|| "gzip 解码器已关闭".to_string())?;
        let mut offset = 0;
        let mut write_error = None;
        while offset < chunk.len() {
            match decoder.write(&chunk[offset..]) {
                Ok(0) => {
                    /*
                     * 单 member 解码器在流结束后不再消费输入。远端命令是
                     * `gzip -c`，正常只会有一个 member；出现剩余字节说明
                     * 远端输出被污染，宁可报错也不能把后半段当明文交出去。
                     */
                    self.trailing_bytes += (chunk.len() - offset) as u64;
                    break;
                }
                Ok(n) => offset += n,
                Err(err) => {
                    let exceeded = decoder.get_ref().cap_exceeded;
                    write_error = Some(if exceeded {
                        GZIP_LIMIT_MESSAGE.to_string()
                    } else {
                        format!("{GZIP_CORRUPT_MESSAGE}：{err}")
                    });
                    break;
                }
            }
        }

        let result = if let Some(message) = write_error {
            Err(message)
        } else {
            let sink = decoder.get_mut();
            if sink.cap_exceeded {
                Err(GZIP_LIMIT_MESSAGE.to_string())
            } else {
                Ok(sink.take_output())
            }
        };
        if let Err(message) = &result {
            self.fail(message.clone());
        }
        result
    }

    /// 刷出剩余明文并校验 CRC32 / ISIZE；截断、CRC 损坏一律返回 Err。
    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if let Some(message) = self.failure.as_ref() {
            return Err(message.clone());
        }
        if self.finished {
            return Ok(Vec::new());
        }
        self.finished = true;

        let mut decoder = self
            .decoder
            .take()
            .ok_or_else(|| "gzip 解码器已关闭".to_string())?;
        let result = (|| {
            let flush_result = decoder.try_finish();
            let sink = decoder.get_mut();
            if sink.cap_exceeded {
                return Err(GZIP_LIMIT_MESSAGE.to_string());
            }
            if let Err(err) = flush_result {
                return Err(format!("{GZIP_CORRUPT_MESSAGE}：{err}"));
            }
            if self.trailing_bytes > 0 {
                return Err(format!(
                    "{GZIP_CORRUPT_MESSAGE}：gzip 流结束后还有 {} 字节",
                    self.trailing_bytes
                ));
            }
            if self.compressed_total < GZIP_MIN_LEN as u64 || self.tail.len() < GZIP_TRAILER_LEN {
                return Err(format!("{GZIP_CORRUPT_MESSAGE}：gzip 流被截断"));
            }

            let crc_expected =
                u32::from_le_bytes([self.tail[0], self.tail[1], self.tail[2], self.tail[3]]);
            let size_expected =
                u32::from_le_bytes([self.tail[4], self.tail[5], self.tail[6], self.tail[7]]);
            let crc_actual = sink.crc.clone().finalize();
            let size_actual = sink.total as u32;
            if crc_expected != crc_actual || size_expected != size_actual {
                return Err(GZIP_CORRUPT_MESSAGE.to_string());
            }

            Ok(sink.take_output())
        })();
        if let Err(message) = &result {
            drop(decoder);
            self.fail(message.clone());
        }
        result
    }

    fn record_input(&mut self, chunk: &[u8]) {
        self.compressed_total += chunk.len() as u64;
        if chunk.len() >= GZIP_TRAILER_LEN {
            self.tail.clear();
            self.tail
                .extend_from_slice(&chunk[chunk.len() - GZIP_TRAILER_LEN..]);
            return;
        }
        self.tail.extend_from_slice(chunk);
        let excess = self.tail.len().saturating_sub(GZIP_TRAILER_LEN);
        if excess > 0 {
            self.tail.drain(..excess);
        }
    }

    fn fail(&mut self, message: String) {
        // 释放 GzDecoder 的 32KB 缓冲与 sink 里尚未取走的明文，避免失败后滞留内存。
        self.decoder = None;
        self.tail.clear();
        self.failure = Some(message);
    }
}

impl Drop for GzipStreamDecoder {
    fn drop(&mut self) {
        // 释放 GzDecoder 内部的 32KB 缓冲和 sink 里尚未取走的明文。
        self.decoder = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::new(1));
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    fn decode_chunks(compressed: &[u8], mut split: impl FnMut() -> usize) -> Vec<u8> {
        let mut decoder = GzipStreamDecoder::new(64 * 1024 * 1024);
        let mut out = Vec::new();
        let mut offset = 0;
        while offset < compressed.len() {
            let want = split().max(1);
            let end = (offset + want).min(compressed.len());
            out.extend(decoder.write(&compressed[offset..end]).unwrap());
            offset = end;
        }
        out.extend(decoder.finish().unwrap());
        out
    }

    #[test]
    fn one_byte_chunks_roundtrip() {
        let text = "2026-12-02 ERROR 中文日志，设备启动完成。\n".repeat(4096);
        let data = text.as_bytes();
        let compressed = gzip(data);
        assert_eq!(decode_chunks(&compressed, || 1), data);
    }

    #[test]
    fn seven_byte_chunks_roundtrip() {
        let data: Vec<u8> = (0..512 * 1024).map(|i| (i * 37 + 11) as u8).collect();
        let compressed = gzip(&data);
        assert_eq!(decode_chunks(&compressed, || 7), data);
    }

    #[test]
    fn random_chunks_roundtrip() {
        let data = "GB18030 兼容中文日志 abcABC\r\n"
            .repeat(20_000)
            .into_bytes();
        let compressed = gzip(&data);
        // 固定种子的 LCG：测试可复现，且分片长度覆盖 1..97 字节。
        let mut seed: u32 = 0x9e37_79b9;
        let mut next = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 16) as usize % 97) + 1
        };
        assert_eq!(decode_chunks(&compressed, &mut next), data);
    }

    #[test]
    fn truncated_tail_is_rejected() {
        let data = b"important tail must never be silently dropped\n".repeat(1024);
        let mut compressed = gzip(&data);
        compressed.truncate(compressed.len() - 5);

        let mut decoder = GzipStreamDecoder::new(8 * 1024 * 1024);
        assert!(decoder.write(&compressed).is_ok());
        let err = decoder.finish().unwrap_err();
        assert!(err.contains("截断") || err.contains("校验失败"), "{err}");
    }

    #[test]
    fn corrupted_crc_is_rejected() {
        let data = b"crc check target data\n".repeat(2048);
        let mut compressed = gzip(&data);
        let last = compressed.len() - 1;
        compressed[last] ^= 0x40;

        let mut decoder = GzipStreamDecoder::new(8 * 1024 * 1024);
        assert!(decoder.write(&compressed).is_ok());
        let err = decoder.finish().unwrap_err();
        assert!(err.contains("校验失败") || err.contains("截断"), "{err}");
    }

    #[test]
    fn corrupted_deflate_body_is_rejected() {
        let data = b"deflate body target data\n".repeat(4096);
        let mut compressed = gzip(&data);
        // 20 字节以后已经进入 deflate 数据区，确保不是只改到 header/trailer。
        let index = 20.min(compressed.len() / 2);
        compressed[index] ^= 0x01;

        let mut decoder = GzipStreamDecoder::new(8 * 1024 * 1024);
        let mut failed = false;
        for chunk in compressed.chunks(13) {
            if decoder.write(chunk).is_err() {
                failed = true;
                break;
            }
        }
        if !failed {
            failed = decoder.finish().is_err();
        }
        assert!(failed, "篡改 deflate 数据后必须报错");
    }

    #[test]
    fn write_failure_is_latched_and_releases_buffers() {
        const LIMIT: usize = 1024;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::new(1));
        encoder.write_all(&vec![0u8; 256 * 1024]).unwrap();
        let compressed = encoder.finish().unwrap();

        let mut decoder = GzipStreamDecoder::new(LIMIT);
        let first = decoder.write(&compressed).unwrap_err();
        assert_eq!(first, GZIP_LIMIT_MESSAGE);
        assert!(decoder.decoder.is_none(), "失败后必须释放内部解码器");
        assert!(decoder.tail.is_empty(), "失败后必须清空 trailer 缓冲");
        assert_eq!(decoder.write(&[0x1f]).unwrap_err(), first);
        assert_eq!(decoder.finish().unwrap_err(), first);
    }

    #[test]
    fn finish_failure_is_latched() {
        let data = b"truncated tail must stay failed\n".repeat(1024);
        let mut compressed = gzip(&data);
        compressed.truncate(compressed.len() - 5);

        let mut decoder = GzipStreamDecoder::new(8 * 1024 * 1024);
        assert!(decoder.write(&compressed).is_ok());
        let first = decoder.finish().unwrap_err();
        assert_eq!(decoder.finish().unwrap_err(), first);
        assert_eq!(decoder.write(&[0x1f]).unwrap_err(), first);
    }

    #[test]
    fn compression_bomb_is_stopped_at_limit() {
        const LIMIT: usize = 32 * 1024 * 1024;
        // 不在测试进程里先造 40MB Vec：分块写 zeros 给编码器。
        let mut encoder = GzEncoder::new(Vec::new(), Compression::new(9));
        let zeros = vec![0u8; 1024 * 1024];
        for _ in 0..40 {
            encoder.write_all(&zeros).unwrap();
        }
        let compressed = encoder.finish().unwrap();
        assert!(compressed.len() < 1024 * 1024, "零数据应被高比例压缩");

        let mut decoder = GzipStreamDecoder::new(LIMIT);
        let mut err = None;
        for chunk in compressed.chunks(4096) {
            match decoder.write(chunk) {
                Ok(_) => {}
                Err(message) => {
                    err = Some(message);
                    break;
                }
            }
        }
        if err.is_none() {
            err = decoder.finish().err();
        }
        assert_eq!(err.as_deref(), Some(GZIP_LIMIT_MESSAGE));
        // 上限必须发生在分配给 sink 的输出上，而不是解出 40MB 后才判断。
        let buffered = decoder
            .decoder
            .as_ref()
            .map_or(0, |decoder| decoder.get_ref().out.capacity());
        assert!(buffered <= LIMIT + 64 * 1024, "buffered={buffered}");
    }
}
