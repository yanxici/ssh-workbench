use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi_derive::napi;

/* ------------------------------ encoding ------------------------------ */

#[napi(object)]
pub struct NativeDetectResult {
    pub content: String,
    pub encoding: String,
}

#[napi(object)]
pub struct NativeStreamEncoding {
    pub encoding: String,
    #[napi(js_name = "bomLen")]
    pub bom_len: u32,
}

#[napi]
pub fn encoding_detect(buf: Buffer) -> NativeDetectResult {
    let decoded = portix_core::encoding::detect(buf.as_ref());
    NativeDetectResult {
        content: decoded.content,
        encoding: decoded.encoding.to_string(),
    }
}

#[napi]
pub fn encoding_encode(content: String, encoding: String) -> Result<Buffer> {
    match portix_core::encoding::encode(&content, &encoding) {
        Ok(bytes) => Ok(bytes.into()),
        Err(err) => Err(Error::from_reason(err)),
    }
}

#[napi]
pub fn encoding_stream_encoding(first: Buffer) -> Result<NativeStreamEncoding> {
    match portix_core::encoding::detect_stream(first.as_ref()) {
        Ok((encoding, bom_len)) => Ok(NativeStreamEncoding {
            encoding: encoding.to_string(),
            bom_len: bom_len as u32,
        }),
        Err(err) => Err(Error::from_reason(err)),
    }
}

/* ----------------------------- text range ----------------------------- */

#[napi(object)]
pub struct NativeGbPendingResult {
    pub pending: Option<u8>,
    pub states: Buffer,
}

fn map_gb_pending(result: Option<u8>, states: [u8; 4]) -> NativeGbPendingResult {
    NativeGbPendingResult {
        pending: result,
        states: Buffer::from(states.to_vec()),
    }
}

#[napi]
pub fn gb_pending_bytes(buf: Buffer, begin: u32) -> NativeGbPendingResult {
    let mut pending = portix_core::text_range::GbPending::new();
    let end = (begin as usize).min(buf.len());
    let result = pending.push_block_backward(&buf[..end]);
    map_gb_pending(result, pending.states())
}

#[napi]
pub fn gb_pending_block(states: Buffer, block: Buffer) -> Result<NativeGbPendingResult> {
    if states.len() != 4 {
        return Err(Error::from_reason("GB18030 状态必须包含 4 个字节"));
    }
    let initial = [states[0], states[1], states[2], states[3]];
    let mut pending = portix_core::text_range::GbPending::from_states(initial);
    let result = pending.push_block_backward(block.as_ref());
    Ok(map_gb_pending(result, pending.states()))
}

#[napi]
pub struct TextDecoderHandle {
    inner: Mutex<portix_core::encoding::StreamDecoder>,
}

#[napi]
impl TextDecoderHandle {
    #[napi(constructor)]
    pub fn new(encoding: String) -> Result<Self> {
        let inner = portix_core::encoding::StreamDecoder::new(&encoding)
            .map_err(Error::from_reason)?;
        Ok(Self {
            inner: Mutex::new(inner),
        })
    }

    #[napi]
    pub fn write(&self, buf: Buffer) -> String {
        // 锁中毒（持锁线程 panic）时不要 abort 整个主进程：解码器没有
        // 「状态被写坏」的中间态，直接取回内层数据继续用是安全的。
        // release 是 panic="abort"，这个分支只会在 debug / 测试 profile 出现。
        let mut guard = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        guard.write(buf.as_ref())
    }

    #[napi]
    pub fn end(&self) -> String {
        let mut guard = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        guard.end()
    }
}

/* -------------------------------- diff -------------------------------- */

#[napi(object)]
pub struct NativeDiffLine {
    #[napi(js_name = "type")]
    pub kind: String,
    pub text: String,
}

#[napi]
pub fn line_diff(old_text: String, new_text: String) -> Vec<NativeDiffLine> {
    portix_core::diff::line_diff(&old_text, &new_text)
        .into_iter()
        .map(|line| NativeDiffLine {
            kind: line.kind.to_string(),
            text: line.text,
        })
        .collect()
}

#[napi]
pub fn line_diff_json(old_text: String, new_text: String) -> String {
    portix_core::diff::line_diff_json(&old_text, &new_text)
}

/* ------------------------------ recorder ------------------------------ */

#[napi(object)]
pub struct NativeTextLogChunk {
    pub text: String,
    #[napi(js_name = "atLineStart")]
    pub at_line_start: bool,
}

#[napi]
pub fn strip_ansi(text: String) -> String {
    portix_core::recorder::strip_ansi(&text)
}

#[napi]
pub fn format_text_log(
    data: String,
    is_input: bool,
    with_timestamp: bool,
    at_line_start: bool,
    clock: String,
) -> NativeTextLogChunk {
    let chunk = portix_core::recorder::format_text_log(
        &data,
        is_input,
        with_timestamp,
        at_line_start,
        &clock,
    );
    NativeTextLogChunk {
        text: chunk.text,
        at_line_start: chunk.at_line_start,
    }
}
