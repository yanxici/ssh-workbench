//! asciinema cast v2 的低内存索引器。
//!
//! 录制器写的是 JSON Lines：首行 header，后面每行 `[秒, "o"|"i", "内容"]`。
//! 回放器早期把整份文件读进 V8、`split('\n')` 后逐行 `JSON.parse`：
//! 50MB 文件在渲染进程里会同时存在原文、行数组和 6 万多个事件对象。
//!
//! 这里只保留「每条事件行的字节偏移 + 时间戳」，正文永远留在磁盘上。
//! 分页读取时按偏移 seek 回去，只把请求的窗口反序列化进 JS。
//! 索引本身不依赖 Node/Electron，napi 层只做类型转换。

use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// 单次分页的硬上限：防止渲染层传一个超大 count 把整份文件重新搬回 JS 堆。
pub const MAX_PAGE_EVENTS: u32 = 10_000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CastHeader {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub timestamp: Option<i64>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CastEvent {
    /// 文件内的事件序号，从 0 开始（不含 header）。
    pub index: u32,
    pub t: f64,
    pub kind: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CastMeta {
    pub header: CastHeader,
    pub events: u32,
    pub duration: f64,
    pub bytes: u64,
    pub bad_lines: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CastChunk {
    pub events: Vec<CastEvent>,
    pub next_index: u32,
    pub total: u32,
    pub done: bool,
}

/// 只保留行偏移与时间戳，正文不驻留内存。
pub struct CastIndex {
    path: PathBuf,
    header: CastHeader,
    offsets: Vec<u64>,
    times: Vec<f64>,
    bytes: u64,
    bad_lines: u32,
    monotonic: bool,
    duration: f64,
}

#[derive(Deserialize)]
struct RawEvent(f64, String, String);

/// 建索引时只校验形状，不把正文复制进 Rust 堆：
/// kind 用 Cow（正常 o/i 直接借用），data 用 RawValue 零拷贝校验 JSON 字符串。
#[derive(Deserialize)]
struct RawEventRef<'a>(f64, #[serde(borrow)] Cow<'a, str>, &'a RawValue);

impl CastIndex {
    /// 建立索引。坏行跳过并计数；空文件与只有 header 的文件都返回 0 事件。
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let path = path.as_ref().to_path_buf();
        let file = File::open(&path).map_err(|err| format!("打开日志失败：{err}"))?;
        let bytes = file.metadata().map_err(|err| err.to_string())?.len();
        let mut reader = BufReader::with_capacity(1024 * 1024, file);

        let mut header = CastHeader::default();
        let mut header_read = false;
        let mut offsets = Vec::new();
        let mut times = Vec::new();
        let mut bad_lines = 0u32;
        let mut line = Vec::new();
        let mut offset = 0u64;
        let mut monotonic = true;
        let mut duration: f64 = 0.0;
        let mut last_t: f64 = 0.0;

        loop {
            line.clear();
            let read = reader
                .read_until(b'\n', &mut line)
                .map_err(|err| format!("读取日志失败：{err}"))?;
            if read == 0 {
                break;
            }
            let line_start = offset;
            offset += read as u64;

            if !header_read {
                header_read = true;
                header = parse_header(&line);
                continue;
            }

            let trimmed = trim_ascii(&line);
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_slice::<RawEventRef>(trimmed) {
                Ok(raw)
                    if raw.0.is_finite()
                        && !raw.1.is_empty()
                        && raw.2.get().trim_start().starts_with('"') =>
                {
                    if raw.0 < last_t {
                        monotonic = false;
                    }
                    last_t = raw.0;
                    if raw.0 > duration {
                        duration = raw.0;
                    }
                    offsets.push(line_start);
                    times.push(raw.0);
                }
                _ => bad_lines = bad_lines.saturating_add(1),
            }
        }

        Ok(Self {
            path,
            header,
            offsets,
            times,
            bytes,
            bad_lines,
            monotonic,
            duration,
        })
    }

    pub fn meta(&self) -> CastMeta {
        CastMeta {
            header: self.header.clone(),
            events: self.offsets.len() as u32,
            duration: self.duration,
            bytes: self.bytes,
            bad_lines: self.bad_lines,
        }
    }

    pub fn total(&self) -> u32 {
        self.offsets.len() as u32
    }

    /// 按事件序号分页。`count` 会被钳到 `MAX_PAGE_EVENTS`。
    pub fn read_range(&self, start: u32, count: u32) -> Result<CastChunk, String> {
        let total = self.total();
        let start = start.min(total);
        if start >= total || count == 0 {
            return Ok(CastChunk {
                events: Vec::new(),
                next_index: start,
                total,
                done: start >= total,
            });
        }
        let take = count.min(MAX_PAGE_EVENTS).min(total - start);
        let end = start + take;
        self.read_slice(start, end)
    }

    /// 按时间窗分页：返回第一个 `t >= from` 的窗口，最多 `limit` 条。
    /// 时间戳非单调的日志（理论上不该出现）退化为线性扫描，保证不漏事件。
    pub fn read_window(&self, from: f64, limit: u32) -> Result<CastChunk, String> {
        let total = self.total();
        if total == 0 || limit == 0 {
            return Ok(CastChunk {
                events: Vec::new(),
                next_index: 0,
                total,
                done: true,
            });
        }
        let from = if from.is_finite() { from } else { 0.0 };
        let start = if self.monotonic {
            self.times.partition_point(|t| *t < from) as u32
        } else {
            self.times.iter().position(|t| *t >= from).unwrap_or(total as usize) as u32
        };
        self.read_range(start, limit)
    }

    fn read_slice(&self, start: u32, end: u32) -> Result<CastChunk, String> {
        let total = self.total();
        let from_offset = self.offsets[start as usize];
        let to_offset = if end as usize >= self.offsets.len() {
            self.bytes
        } else {
            self.offsets[end as usize]
        };
        let len = to_offset.saturating_sub(from_offset) as usize;

        let mut file = File::open(&self.path).map_err(|err| format!("打开日志失败：{err}"))?;
        file.seek(SeekFrom::Start(from_offset))
            .map_err(|err| format!("定位日志失败：{err}"))?;
        let mut buf = vec![0u8; len];
        file.read_exact(&mut buf)
            .map_err(|err| format!("读取日志失败：{err}"))?;

        let mut events = Vec::with_capacity((end - start) as usize);
        for line in buf.split_inclusive(|b| *b == b'\n') {
            let trimmed = trim_ascii(line);
            if trimmed.is_empty() {
                continue;
            }
            let Ok(raw) = serde_json::from_slice::<RawEvent>(trimmed) else {
                continue;
            };
            // 必须与 open() 的入选条件完全一致：空 kind 行不建索引，
            // 切片时若放进来会让 events.len() 超过 total，后续 index 全部错位。
            if !raw.0.is_finite() || raw.1.is_empty() {
                continue;
            }
            events.push(CastEvent {
                // 索引里只有合法事件行：跳过坏行/空行后，第 n 条事件的绝对
                // 序号就是 start + n，不能拿物理行号顶替。
                index: start + events.len() as u32,
                t: raw.0,
                kind: if raw.1 == "i" { "i".to_string() } else { "o".to_string() },
                data: raw.2,
            });
        }
        Ok(CastChunk {
            events,
            next_index: end,
            total,
            done: end >= total,
        })
    }
}

fn parse_header(line: &[u8]) -> CastHeader {
    let trimmed = trim_ascii(line);
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(trimmed) else {
        return CastHeader::default();
    };
    let get_u32 = |key: &str| value.get(key).and_then(|v| v.as_u64()).map(|v| v as u32);
    CastHeader {
        version: get_u32("version").unwrap_or(2),
        width: get_u32("width").unwrap_or(80),
        height: get_u32("height").unwrap_or(24),
        timestamp: value.get("timestamp").and_then(|v| v.as_i64()),
        title: value
            .get("title")
            .and_then(|v| v.as_str())
            .map(|v| v.to_string()),
    }
}

fn trim_ascii(line: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = line.len();
    while start < end && line[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && line[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &line[start..end]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_cast(lines: &[&str]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "portix-cast-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sample.cast");
        let mut file = File::create(&path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        path
    }

    fn open_lines(lines: &[&str]) -> CastIndex {
        CastIndex::open(write_cast(lines)).unwrap()
    }

    #[test]
    fn header_and_events() {
        let index = open_lines(&[
            r#"{"version":2,"width":120,"height":32,"title":"A区"}"#,
            r#"[0.1,"o","hello\n"]"#,
            r#"[0.2,"i","ls\r"]"#,
        ]);
        let meta = index.meta();
        assert_eq!(meta.header.version, 2);
        assert_eq!(meta.header.width, 120);
        assert_eq!(meta.header.title.as_deref(), Some("A区"));
        assert_eq!(meta.events, 2);
        assert_eq!(meta.duration, 0.2);
        let chunk = index.read_range(0, 10).unwrap();
        assert_eq!(chunk.events.len(), 2);
        assert_eq!(chunk.events[1].kind, "i");
        assert_eq!(chunk.events[1].data, "ls\r");
        assert!(chunk.done);
    }

    #[test]
    fn bad_lines_are_skipped_and_counted() {
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24}"#,
            r#"[0.1,"o","ok"]"#,
            "not json",
            r#"["x","o","bad t"]"#,
            r#"[0.3,"o","tail"]"#,
        ]);
        assert_eq!(index.meta().events, 2);
        assert_eq!(index.meta().bad_lines, 2);
        assert_eq!(index.read_range(0, 10).unwrap().events.len(), 2);
    }

    #[test]
    fn empty_kind_lines_are_skipped_by_index_and_slice() {
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24}"#,
            r#"[0.1,"o","before"]"#,
            r#"[0.2,"","ghost"]"#,
            r#"[0.3,"o","after"]"#,
        ]);
        assert_eq!(index.meta().events, 2);
        assert_eq!(index.meta().bad_lines, 1);
        let chunk = index.read_range(0, 10).unwrap();
        assert_eq!(chunk.events.len(), 2);
        assert_eq!(chunk.events[0].index, 0);
        assert_eq!(chunk.events[0].data, "before");
        assert_eq!(chunk.events[1].index, 1);
        assert_eq!(chunk.events[1].data, "after");
        assert_eq!(chunk.next_index, 2);
        assert!(chunk.done);
    }

    #[test]
    fn empty_file_and_header_only() {
        let empty = open_lines(&[]);
        assert_eq!(empty.meta().events, 0);
        assert_eq!(empty.read_range(0, 10).unwrap().events.len(), 0);

        let header_only = open_lines(&[r#"{"version":2,"width":80,"height":24}"#]);
        assert_eq!(header_only.meta().events, 0);
        assert!(header_only.read_window(0.0, 10).unwrap().done);
    }

    #[test]
    fn utf8_multibyte_and_escapes() {
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24,"title":"中文标题"}"#,
            r#"[0.1,"o","中文 😀 \u001b[32mok\u001b[0m"]"#,
            r#"[0.2,"o","quote \" slash \\ newline \n"]"#,
        ]);
        let chunk = index.read_range(0, 10).unwrap();
        assert_eq!(chunk.events[0].data, "中文 😀 \u{1b}[32mok\u{1b}[0m");
        assert_eq!(chunk.events[1].data, "quote \" slash \\ newline \n");
    }

    #[test]
    fn range_boundaries_do_not_mix_lines() {
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24}"#,
            r#"[0.1,"o","a"]"#,
            r#"[0.2,"o","b"]"#,
            r#"[0.3,"o","c"]"#,
        ]);
        let first = index.read_range(0, 1).unwrap();
        assert_eq!(first.events[0].data, "a");
        assert_eq!(first.next_index, 1);
        let second = index.read_range(1, 1).unwrap();
        assert_eq!(second.events[0].data, "b");
        let tail = index.read_range(2, 99).unwrap();
        assert_eq!(tail.events[0].data, "c");
        assert!(tail.done);
        assert_eq!(tail.next_index, 3);
        assert!(index.read_range(3, 1).unwrap().events.is_empty());
    }

    #[test]
    fn time_window_uses_binary_search() {
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24}"#,
            r#"[0.1,"o","a"]"#,
            r#"[10.5,"o","b"]"#,
            r#"[20.0,"o","c"]"#,
            r#"[21.0,"o","d"]"#,
        ]);
        let chunk = index.read_window(10.0, 2).unwrap();
        assert_eq!(chunk.events[0].data, "b");
        assert_eq!(chunk.events[1].data, "c");
        assert_eq!(chunk.next_index, 3);

        let past_end = index.read_window(99.0, 2).unwrap();
        assert!(past_end.events.is_empty());
        assert!(past_end.done);
    }

    #[test]
    fn large_single_line_is_not_split() {
        let payload = "x".repeat(2 * 1024 * 1024);
        let line = format!(r#"[0.1,"o","{payload}"]"#);
        let index = open_lines(&[
            r#"{"version":2,"width":80,"height":24}"#,
            line.as_str(),
            r#"[0.2,"o","after"]"#,
        ]);
        let chunk = index.read_range(0, 10).unwrap();
        assert_eq!(chunk.events.len(), 2);
        assert_eq!(chunk.events[0].data.len(), payload.len());
        assert_eq!(chunk.events[1].data, "after");
    }
}
