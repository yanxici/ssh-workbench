use memchr::memmem;
use regex::bytes::{Regex, RegexBuilder};

/// 行索引：一次扫描记录每行起始字节偏移。
///
/// 同时识别 `\n` 与 `\r\n`（行内容保留 `\r`，与 JS 的 `split('\n')` 一致），
/// 不复制原文，搜索时直接在原始字节上走。
pub struct LineIndex {
    data: Vec<u8>,
    offsets: Vec<u32>,
}

pub struct SearchHits {
    /// UTF-16 code unit 区间，与 CodeMirror / JS string 下标一致
    pub positions: Vec<u32>,
    pub truncated: bool,
}

impl LineIndex {
    pub fn new(data: Vec<u8>) -> Self {
        let mut offsets = Vec::with_capacity(data.len() / 32 + 1);
        offsets.push(0u32);
        for idx in memchr::memchr_iter(b'\n', &data) {
            offsets.push((idx + 1) as u32);
        }
        Self { data, offsets }
    }

    pub fn line_count(&self) -> u32 {
        if self.data.is_empty() {
            0
        } else {
            self.offsets.len() as u32
        }
    }

    /// 取 `[start_line, end_line)`，包含行间换行；越界自动截断。
    pub fn slice(&self, start_line: u32, end_line: u32) -> String {
        if self.data.is_empty() {
            return String::new();
        }
        let lines = self.offsets.len() as u32;
        let start = start_line.min(lines);
        if start >= lines {
            return String::new();
        }
        let end = end_line.min(lines).max(start);
        let from = self.offsets[start as usize] as usize;
        let to = if end as usize >= self.offsets.len() {
            self.data.len()
        } else {
            self.offsets[end as usize] as usize
        };
        String::from_utf8_lossy(&self.data[from..to]).into_owned()
    }

    pub fn data(&self) -> &[u8] {
        &self.data
    }

    pub fn search_literal(&self, query: &str, case_sensitive: bool, limit: u32) -> SearchHits {
        search_literal(&self.data, query.as_bytes(), case_sensitive, limit)
    }

    pub fn search_regex(&self, pattern: &str, case_sensitive: bool, limit: u32) -> Result<SearchHits, String> {
        search_regex(&self.data, pattern, case_sensitive, limit)
    }
}

/// 字面量搜索。大小写不敏感时不做整份 lowercase 副本：
/// ASCII 走字节级折叠，非 ASCII 走逐字符比较，内存占用与原文一致。
pub fn search_literal(haystack: &[u8], needle: &[u8], case_sensitive: bool, limit: u32) -> SearchHits {
    let mut byte_hits = Vec::new();
    if needle.is_empty() {
        return SearchHits {
            positions: Vec::new(),
            truncated: false,
        };
    }
    let max = limit as usize;
    let mut count = 0usize;
    let mut from = 0usize;

    while from <= haystack.len() {
        let found = if case_sensitive {
            memmem::find(&haystack[from..], needle)
                .map(|idx| (from + idx, from + idx + needle.len()))
        } else {
            find_ignore_case(&haystack[from..], needle).map(|(start, end)| (from + start, from + end))
        };
        let Some((start, end)) = found else { break };
        count += 1;
        if count <= max {
            byte_hits.push((start, end));
        }
        if count > max {
            break;
        }
        from = end.max(start + 1);
    }

    SearchHits {
        positions: to_utf16_positions(haystack, &byte_hits),
        truncated: count > max,
    }
}

pub fn search_regex(haystack: &[u8], pattern: &str, case_sensitive: bool, limit: u32) -> Result<SearchHits, String> {
    let regex: Regex = RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|err| format!("正则表达式无效：{err}"))?;
    let max = limit as usize;
    let mut byte_hits = Vec::new();
    let mut count = 0usize;
    for found in regex.find_iter(haystack) {
        // 空匹配会让 `find_iter` 前进 1 字节；与 JS 正则的 lastIndex 语义
        // 不完全一样，但高亮/编辑器的空匹配本身没有可视意义，保持非空匹配。
        if found.start() == found.end() {
            continue;
        }
        count += 1;
        if count <= max {
            byte_hits.push((found.start(), found.end()));
        }
        if count > max {
            break;
        }
    }
    Ok(SearchHits {
        positions: to_utf16_positions(haystack, &byte_hits),
        truncated: count > max,
    })
}

/// 批量高亮：每条规则独立搜索后按起点合并，返回扁平区间。
pub fn search_rules(haystack: &[u8], patterns: &[String], case_sensitive: bool, limit_per_rule: u32) -> Vec<u32> {
    let mut all: Vec<(u32, u32)> = Vec::new();
    for pattern in patterns {
        let hits =
            search_literal(haystack, pattern.as_bytes(), case_sensitive, limit_per_rule).positions;
        for idx in (0..hits.len()).step_by(2) {
            all.push((hits[idx], hits[idx + 1]));
        }
    }
    all.sort_unstable_by_key(|pair| (pair.0, pair.1));
    all.dedup();
    all.into_iter().flat_map(|(start, end)| [start, end]).collect()
}

fn find_ignore_case(haystack: &[u8], needle: &[u8]) -> Option<(usize, usize)> {
    if needle.is_ascii() {
        let first = needle[0].to_ascii_lowercase();
        let mut offset = 0usize;
        while let Some(pos) = memchr::memchr2(first, first.to_ascii_uppercase(), &haystack[offset..]) {
            let start = offset + pos;
            if start + needle.len() <= haystack.len()
                && haystack[start..start + needle.len()].eq_ignore_ascii_case(needle)
            {
                return Some((start, start + needle.len()));
            }
            offset = start + 1;
        }
        return None;
    }

    // 非 ASCII：逐 char 比较，避免复制整份小写副本。中文没有大小写，
    // 实际开销只落在真正含变音符的西文上。返回原始字节区间，绝不把
    // `to_lowercase` 展开后的字符下标直接回填到原字符串。
    let needle_text = std::str::from_utf8(needle).ok()?;
    let needle_lower: Vec<char> = needle_text.to_lowercase().chars().collect();
    if needle_lower.is_empty() {
        return None;
    }
    let mut start = 0usize;
    while start < haystack.len() {
        let mut lowered: Vec<(char, usize)> = Vec::with_capacity(needle_lower.len());
        let mut pos = start;
        while lowered.len() < needle_lower.len() {
            let Some((ch, len)) = decode_char(haystack, pos) else {
                break;
            };
            pos += len;
            for lower in ch.to_lowercase() {
                lowered.push((lower, pos));
            }
        }
        if lowered.len() >= needle_lower.len()
            && lowered
                .iter()
                .take(needle_lower.len())
                .zip(needle_lower.iter())
                .all(|((actual, _), expected)| actual == expected)
        {
            return Some((start, lowered[needle_lower.len() - 1].1));
        }
        start += decode_char(haystack, start).map_or(1, |(_, len)| len);
    }
    None
}

/// 把所有匹配边界按字节顺序一次性换算成 UTF-16 下标。
///
/// 旧写法对每个匹配都从文件头重新 `from_utf8_lossy`，5000 个匹配 × 64MB
/// 就是 320GB 的重复扫描 —— 基准里比 JS 慢一个数量级。这里只走一遍。
fn to_utf16_positions(bytes: &[u8], hits: &[(usize, usize)]) -> Vec<u32> {
    let mut out = Vec::with_capacity(hits.len() * 2);
    let mut cursor = 0usize;
    let mut units = 0u32;
    for (start, end) in hits {
        let end = (*end).max(*start);
        // start 落在多字节 UTF-8 内部时停在字符起点，避免 start 越过 end 或漏掉该字符
        while cursor < *start {
            if cursor >= bytes.len() {
                break;
            }
            let (bytes_len, utf16) = advance(bytes, cursor);
            if bytes_len == 0 || cursor + bytes_len > *start {
                break;
            }
            cursor += bytes_len;
            units += utf16;
        }
        let start_units = units;
        out.push(start_units);
        while cursor < end {
            if cursor >= bytes.len() {
                break;
            }
            let (bytes_len, utf16) = advance(bytes, cursor);
            if bytes_len == 0 {
                break;
            }
            cursor += bytes_len;
            units += utf16;
        }
        out.push(units.max(start_units));
    }
    out
}

fn advance(bytes: &[u8], pos: usize) -> (usize, u32) {
    if pos >= bytes.len() {
        return (0, 0);
    }
    let b = bytes[pos];
    if b < 0x80 {
        return (1, 1);
    }
    let expected = match b {
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        // standalone continuation / invalid lead：按 1 字节替换
        _ => return (1, 1),
    };
    let mut consumed = 1usize;
    while consumed < expected
        && pos + consumed < bytes.len()
        && (bytes[pos + consumed] & 0xc0) == 0x80
    {
        consumed += 1;
    }
    if consumed < expected {
        // 截断序列：Node 会把 lead + 已收集的续字节合并成一个 U+FFFD
        return (consumed, 1);
    }
    if std::str::from_utf8(&bytes[pos..pos + expected]).is_ok() {
        (expected, if expected == 4 { 2 } else { 1 })
    } else {
        // 完整但非法的序列（overlong / surrogate / 越界）按首字节替换，
        // 后续续字节下一轮各自成为替换字符，与 Node 的解码结果一致。
        (1, 1)
    }
}

/// 只接受合法 UTF-8；非法字节返回 None，由调用方按 1 字节跳过。
fn decode_char(bytes: &[u8], pos: usize) -> Option<(char, usize)> {
    if pos >= bytes.len() {
        return None;
    }
    let expected = match bytes[pos] {
        0x00..=0x7f => 1,
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => return None,
    };
    if pos + expected > bytes.len() {
        return None;
    }
    let ch = std::str::from_utf8(&bytes[pos..pos + expected])
        .ok()?
        .chars()
        .next()?;
    Some((ch, expected))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_slice_and_count() {
        let index = LineIndex::new(b"a\r\nb\nc".to_vec());
        assert_eq!(index.line_count(), 3);
        assert_eq!(index.slice(0, 2), "a\r\nb\n");
        assert_eq!(index.slice(2, 9), "c");
    }

    #[test]
    fn literal_limit_semantics_match_js() {
        let hits = search_literal(b"aaaa", b"aa", true, 1);
        assert_eq!(hits.positions, vec![0, 2]);
        assert!(hits.truncated);
    }

    #[test]
    fn utf16_offsets_for_chinese() {
        let hits = search_literal("中文abc".as_bytes(), "abc".as_bytes(), true, 10);
        assert_eq!(hits.positions, vec![2, 5]);
    }

    #[test]
    fn invalid_regex_is_an_error() {
        assert!(search_regex(b"abc", "(", true, 10).is_err());
    }

    #[test]
    fn slice_out_of_range_returns_empty() {
        let index = LineIndex::new(b"a\nb\nc".to_vec());
        assert_eq!(index.slice(999, 1005), "");
    }

    #[test]
    fn utf16_offsets_handle_invalid_utf8_and_emoji() {
        // Node: Buffer.from([0x61,0xe4,0xb8,0x61,0x62,0x63]).toString() === "a�abc"
        let data = b"a\xe4\xb8abc";
        let hits = search_literal(data, b"abc", true, 10);
        assert_eq!(hits.positions, vec![2, 5]);

        let hits = search_literal("😀abc".as_bytes(), b"abc", true, 10);
        assert_eq!(hits.positions, vec![2, 5]);

        let hits = search_literal(b"\xffabc", b"abc", true, 10);
        assert_eq!(hits.positions, vec![1, 4]);
    }

    #[test]
    fn literal_limit_stops_after_one_extra_hit() {
        let data = "aaaa".repeat(4096);
        let hits = search_literal(data.as_bytes(), b"aa", true, 1);
        assert_eq!(hits.positions, vec![0, 2]);
        assert!(hits.truncated);
    }

    #[test]
    fn utf16_positions_handle_mid_multibyte_boundaries() {
        // "中" occupies bytes 0..3 (1 UTF-16 unit), "a" is byte 3
        let pos = to_utf16_positions("中a".as_bytes(), &[(1, 2), (3, 4)]);
        assert_eq!(pos, vec![0, 1, 1, 2]);
        let rev = to_utf16_positions("中a".as_bytes(), &[(2, 1)]);
        assert!(rev[0] <= rev[1]);
    }
}

