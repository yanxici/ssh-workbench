/// 跨 chunk 未闭合 ANSI 尾部暂存上限（防止畸形序列无限吞字）。
pub const MAX_PENDING_ANSI: usize = 256;

/// 分离 chunk 末尾尚未闭合的 ESC / CSI / OSC 前缀，供下一 chunk 接续剥离。
pub fn split_incomplete_ansi(chunk: &str, prev_pending: &str) -> (String, String) {
    let combined = if prev_pending.is_empty() {
        chunk.to_string()
    } else {
        let mut s = String::with_capacity(prev_pending.len() + chunk.len());
        s.push_str(prev_pending);
        s.push_str(chunk);
        s
    };
    let Some(last_esc) = combined.rfind('\u{1b}') else {
        return (combined, String::new());
    };
    let tail = &combined[last_esc..];
    if tail.len() > MAX_PENDING_ANSI {
        return (combined, String::new());
    }
    let bytes = tail.as_bytes();
    if bytes.len() == 1 {
        return (combined[..last_esc].to_string(), tail.to_string());
    }
    if bytes[1] == b'[' {
        if bytes[2..].iter().any(|&b| (0x40..=0x7e).contains(&b)) {
            return (combined, String::new());
        }
        return (combined[..last_esc].to_string(), tail.to_string());
    }
    if bytes[1] == b']' {
        let mut j = 2usize;
        while j < bytes.len() {
            if bytes[j] == 0x07 || (bytes[j] == 0x1b && bytes.get(j + 1) == Some(&b'\\')) {
                return (combined, String::new());
            }
            j += 1;
        }
        return (combined[..last_esc].to_string(), tail.to_string());
    }
    (combined, String::new())
}

/// 跨 chunk 剥离 ANSI 控制序列，返回 `(可输出文本, 待接续尾部)`。
pub fn strip_ansi_chunk(chunk: &str, prev_pending: &str) -> (String, String) {
    let (ready, pending) = split_incomplete_ansi(chunk, prev_pending);
    (strip_ansi(&ready), pending)
}

/// 去 ANSI 转义序列，逐字移植 TS `stripAnsi`。
///
/// 手写扫描而不是大正则：OSC/CSI 的转义层数一多，正则的可读性和可维护性
/// 都会崩掉；这里每个分支只描述一件事。
pub fn strip_ansi(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let ch = text[i..].chars().next().unwrap();
        if ch != '\u{1b}' {
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let next = bytes.get(i + 1).copied();
        if next == Some(b'[') {
            let mut j = i + 2;
            while j < bytes.len() {
                let code = bytes[j];
                if (0x40..=0x7e).contains(&code) {
                    break;
                }
                j += 1;
            }
            i = (j + 1).min(bytes.len());
            continue;
        }
        if next == Some(b']') {
            let mut j = i + 2;
            while j < bytes.len() {
                if bytes[j] == 0x07 {
                    break;
                }
                if bytes[j] == 0x1b && bytes.get(j + 1) == Some(&b'\\') {
                    break;
                }
                j += 1;
            }
            i = if bytes.get(j) == Some(&0x07) {
                (j + 1).min(bytes.len())
            } else {
                (j + 2).min(bytes.len())
            };
            continue;
        }
        // ESC 后面可能是任意 UTF-8 字符（远端输出 ESC 后直接跟中文/Emoji）。
        // 只跳一个字节会落进多字节字符内部，下一轮 `text[i..]` 直接 panic。
        i += 1;
        if let Some(ch) = text[i..].chars().next() {
            i += ch.len_utf8();
        }
    }
    out.replace('\u{7}', "")
}

pub struct TextLogChunk {
    pub text: String,
    pub at_line_start: bool,
}

/// 生成纯文本日志片段，逻辑与 `Recorder.writeText` 相同。
pub fn format_text_log(
    data: &str,
    is_input: bool,
    with_timestamp: bool,
    at_line_start: bool,
    clock: &str,
) -> TextLogChunk {
    let stripped = strip_ansi(data).replace("\r\n", "\n").replace('\r', "\n");
    if stripped.is_empty() {
        return TextLogChunk {
            text: String::new(),
            at_line_start,
        };
    }
    let segments: Vec<&str> = stripped.split('\n').collect();
    let mut out = String::with_capacity(stripped.len() + 32);
    let mut line_start = at_line_start;
    for (idx, seg) in segments.iter().enumerate() {
        let last = idx + 1 == segments.len();
        if !seg.is_empty() {
            if line_start {
                if with_timestamp {
                    out.push('[');
                    out.push_str(clock);
                    out.push_str("] ");
                }
                if is_input {
                    out.push_str("> ");
                }
            }
            out.push_str(seg);
            line_start = false;
        }
        if !last {
            out.push('\n');
            line_start = true;
        }
    }
    TextLogChunk {
        text: out,
        at_line_start: line_start,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_csi_and_osc() {
        let text = "\u{1b}[32mroot\u{1b}[0m:\u{1b}]0;title\u{7}/var\n";
        assert_eq!(strip_ansi(text), "root:/var\n");
    }

    #[test]
    fn timestamps_only_at_real_line_start() {
        let chunk = format_text_log("a\r\nb\r\n", false, true, true, "00:00:00.000");
        assert_eq!(chunk.text, "[00:00:00.000] a\n[00:00:00.000] b\n");
        assert!(chunk.at_line_start);
    }

    #[test]
    fn escape_before_multibyte_does_not_panic() {
        assert_eq!(strip_ansi("\u{1b}中文abc"), "文abc");
        assert_eq!(strip_ansi("\u{1b}😀end"), "end");
        assert_eq!(strip_ansi("\u{1b}"), "");
        assert_eq!(strip_ansi("\u{1b}[32"), "");
        assert_eq!(strip_ansi("\u{1b}]0;中文"), "");
    }

    #[test]
    fn strips_split_ansi_across_chunks() {
        let (a, pending) = strip_ansi_chunk("hello\u{1b}[3", "");
        assert_eq!(a, "hello");
        let (b, pending2) = strip_ansi_chunk("2mworld", &pending);
        assert_eq!(b, "world");
        assert!(pending2.is_empty());

        let (c, op) = strip_ansi_chunk("x\u{1b}]0;tit", "");
        assert_eq!(c, "x");
        let (d, op2) = strip_ansi_chunk("le\u{7}y", &op);
        assert_eq!(d, "y");
        assert!(op2.is_empty());

        let malformed = format!("ok\u{1b}[{}", "3".repeat(MAX_PENDING_ANSI + 10));
        let (_ready, mp) = split_incomplete_ansi(&malformed, "");
        assert!(mp.is_empty());
    }
}

