use encoding_rs::{CoderResult, DecoderResult, Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};

/// 整文件编码探测结果。`encoding` 取值与 TS 的 `TextEncoding` 完全一致。
pub struct DecodedText {
    pub content: String,
    pub encoding: &'static str,
}

/// 流式解码器。`write` 可以接收任意切分边界，内部会保留不完整的多字节尾巴。
pub struct StreamDecoder {
    inner: encoding_rs::Decoder,
}

impl StreamDecoder {
    pub fn new(encoding: &str) -> Result<Self, String> {
        Ok(Self {
            inner: encoding_for_name(encoding)?.new_decoder_without_bom_handling(),
        })
    }

    pub fn write(&mut self, buf: &[u8]) -> String {
        decode_chunk(&mut self.inner, buf, false)
    }

    pub fn end(&mut self) -> String {
        decode_chunk(&mut self.inner, &[], true)
    }
}

fn encoding_for_name(name: &str) -> Result<&'static Encoding, String> {
    match name {
        "utf-8" => Ok(UTF_8),
        "utf-16le" => Ok(UTF_16LE),
        "utf-16be" => Ok(UTF_16BE),
        "gb18030" => Ok(GB18030),
        other => Err(format!("不支持的文本编码：{other}")),
    }
}

/// 按编码把文本编回字节，写回远程文件时必须与读入时一致。
///
/// UTF-16 一定补 BOM：`detect` 读入时剥掉了它，写回不补的话 Windows
/// 记事本 / PowerShell 5 会按 ANSI 解释，中文全部损坏。
pub fn encode(content: &str, encoding: &str) -> Result<Vec<u8>, String> {
    match encoding {
        "utf-8" => Ok(content.as_bytes().to_vec()),
        "utf-16le" => {
            let mut out = Vec::with_capacity(2 + content.len() * 2);
            out.extend_from_slice(&[0xff, 0xfe]);
            for unit in content.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            Ok(out)
        }
        "utf-16be" => {
            let mut out = Vec::with_capacity(2 + content.len() * 2);
            out.extend_from_slice(&[0xfe, 0xff]);
            for unit in content.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            Ok(out)
        }
        "gb18030" => {
            let (bytes, _, had_errors) = GB18030.encode(content);
            if had_errors {
                return Err("文本包含 GB18030 无法表示的字符".into());
            }
            Ok(bytes.into_owned())
        }
        other => Err(format!("不支持的文本编码：{other}")),
    }
}

/// 猜一段字节的文本编码。判定顺序与 TS 版 `detectTextEncoding` 一致：
/// BOM → 严格 UTF-8 → GB18030 → 兜底 UTF-8。
pub fn detect(buf: &[u8]) -> DecodedText {
    if buf.len() >= 3 && buf[0] == 0xef && buf[1] == 0xbb && buf[2] == 0xbf {
        return DecodedText {
            content: decode_lenient(UTF_8, &buf[3..]),
            encoding: "utf-8",
        };
    }
    if buf.len() >= 2 && buf[0] == 0xff && buf[1] == 0xfe {
        // 与 Node 的 Buffer.toString('utf-16le') 对齐：奇数尾巴直接丢弃，
        // 不能交给解码器补 U+FFFD，否则截断文件的最后一个半码元会凭空多一个字。
        let end = 2 + ((buf.len() - 2) & !1);
        return DecodedText {
            content: decode_lenient(UTF_16LE, &buf[2..end]),
            encoding: "utf-16le",
        };
    }
    if buf.len() >= 2 && buf[0] == 0xfe && buf[1] == 0xff {
        // 奇数尾巴丢掉，避免把半个码元解成替换字符
        let end = 2 + ((buf.len() - 2) & !1);
        return DecodedText {
            content: decode_lenient(UTF_16BE, &buf[2..end]),
            encoding: "utf-16be",
        };
    }
    if let Some(content) = decode_strict_utf8(buf) {
        return DecodedText {
            content,
            encoding: "utf-8",
        };
    }
    let (content, had_errors) = GB18030.decode_without_bom_handling(buf);
    if !had_errors {
        return DecodedText {
            content: content.into_owned(),
            encoding: "gb18030",
        };
    }
    DecodedText {
        content: decode_lenient(UTF_8, buf),
        encoding: "utf-8",
    }
}

/// 首包判定：返回编码与需要跳过的 BOM 长度。
///
/// 无 BOM 时用「允许尾部不完整」的严格 UTF-8 校验；GB18030 只作为
/// 二次候选，避免把合法 UTF-8 误判成 GBK。
pub fn detect_stream(first: &[u8]) -> Result<(&'static str, usize), String> {
    if first.len() >= 3 && first[0] == 0xef && first[1] == 0xbb && first[2] == 0xbf {
        return Ok(("utf-8", 3));
    }
    if first.len() >= 2 && first[0] == 0xff && first[1] == 0xfe {
        return Ok(("utf-16le", 2));
    }
    if first.len() >= 2 && first[0] == 0xfe && first[1] == 0xff {
        return Ok(("utf-16be", 2));
    }
    if first.contains(&0) {
        return Err("该文件看起来是二进制文件，无法以文本方式编辑".into());
    }
    if strict_utf8_prefix(first) {
        return Ok(("utf-8", 0));
    }
    if gb18030_prefix_clean(first) {
        return Ok(("gb18030", 0));
    }
    Ok(("utf-8", 0))
}

fn decode_lenient(encoding: &'static Encoding, buf: &[u8]) -> String {
    let (text, _) = encoding.decode_without_bom_handling(buf);
    text.into_owned()
}

fn decode_strict_utf8(buf: &[u8]) -> Option<String> {
    UTF_8
        .decode_without_bom_handling_and_without_replacement(buf)
        .map(|text| text.into_owned())
}

fn strict_utf8_prefix(buf: &[u8]) -> bool {
    let mut decoder = UTF_8.new_decoder_without_bom_handling();
    let mut out = String::with_capacity(buf.len());
    let mut consumed = 0usize;
    loop {
        let (result, read) =
            decoder.decode_to_string_without_replacement(&buf[consumed..], &mut out, false);
        consumed += read;
        match result {
            // 只有「完整解出过至少一个字符」或输入本身为空时才算 UTF-8。
            // 否则一个孤立的 UTF-8 lead（恰好也是 GB18030 首字节）会被
            // 误判为 utf-8；真实首包很大，不影响正常的中文 UTF-8 文件。
            DecoderResult::InputEmpty => return !out.is_empty() || buf.is_empty(),
            DecoderResult::Malformed(_, _) => return false,
            DecoderResult::OutputFull => out.reserve(out.len().max(64)),
        }
    }
}

fn gb18030_prefix_clean(buf: &[u8]) -> bool {
    let mut decoder = GB18030.new_decoder_without_bom_handling();
    let mut out = String::with_capacity(buf.len());
    let mut consumed = 0usize;
    loop {
        let (result, read, had_errors) =
            decoder.decode_to_string(&buf[consumed..], &mut out, false);
        // 必须累计已消费的字节并从剩余输入继续解码。丢弃 read 会让纯中文
        // GB18030（UTF-8 输出比输入更大）在 OutputFull 后从 buf[0] 重头再来，
        // 形成无限循环并把内存吃光。
        consumed += read;
        if had_errors {
            return false;
        }
        if result == CoderResult::InputEmpty {
            break;
        }
        out.reserve(out.len().max(64));
    }
    !out.contains('\u{fffd}')
}

fn decode_chunk(decoder: &mut encoding_rs::Decoder, buf: &[u8], last: bool) -> String {
    let mut out = String::with_capacity(buf.len().saturating_mul(2).max(32));
    let mut consumed = 0usize;
    loop {
        let (result, read, _had_errors) =
            decoder.decode_to_string(&buf[consumed..], &mut out, last && consumed == buf.len());
        consumed += read;
        match result {
            CoderResult::InputEmpty => break,
            CoderResult::OutputFull => out.reserve(out.len().max(32)),
        }
        if consumed >= buf.len() && result == CoderResult::InputEmpty {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_bom_and_roundtrips_utf16() {
        let text = "中文 line\n";
        let bytes = encode(text, "utf-16le").unwrap();
        let decoded = detect(&bytes);
        assert_eq!(decoded.encoding, "utf-16le");
        assert_eq!(decoded.content, text);
    }

    #[test]
    fn gb18030_split_chunk_is_not_mojibake() {
        let text = "中文日志";
        let bytes = encode(text, "gb18030").unwrap();
        let split = bytes.len() / 2;
        let (encoding, bom) = detect_stream(&bytes[..split]).unwrap();
        assert_eq!(encoding, "gb18030");
        let mut dec = StreamDecoder::new(encoding).unwrap();
        let mut out = dec.write(&bytes[bom..split]);
        out.push_str(&dec.write(&bytes[split..]));
        out.push_str(&dec.end());
        assert_eq!(out, text);
    }

    #[test]
    fn strict_utf8_beats_gb18030() {
        let decoded = detect("普通 UTF-8 日志".as_bytes());
        assert_eq!(decoded.encoding, "utf-8");
    }

    #[test]
    fn large_pure_chinese_gb18030_prefix_terminates() {
        // 纯中文（无 ASCII）会把 2 字节 GB18030 膨胀成 3 字节 UTF-8。
        // 旧实现忽略 read 后会在 OutputFull 上无限重解码，本用例会直接挂死。
        let text = "中文日志".repeat(1500);
        let bytes = encode(&text, "gb18030").unwrap();
        assert!(bytes.len() > 4096);
        let (encoding, bom) = detect_stream(&bytes).unwrap();
        assert_eq!((encoding, bom), ("gb18030", 0));
    }

    #[test]
    fn single_gb18030_lead_is_not_misdetected_as_utf8() {
        let bytes = encode("中", "gb18030").unwrap();
        let (encoding, bom) = detect_stream(&bytes[..1]).unwrap();
        assert_eq!((encoding, bom), ("gb18030", 0));
    }
}

