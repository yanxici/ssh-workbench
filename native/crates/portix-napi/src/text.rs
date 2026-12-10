use napi::bindgen_prelude::*;
use napi_derive::napi;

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

