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
}

