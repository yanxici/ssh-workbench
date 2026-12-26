use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct NativeTftpOption {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct NativeTftpRrq {
    pub filename: String,
    pub mode: String,
    pub options: Vec<NativeTftpOption>,
}

#[napi]
pub fn tftp_parse_rrq(payload: Buffer) -> Option<NativeTftpRrq> {
    portix_core::tftp::parse_rrq(payload.as_ref()).map(|request| NativeTftpRrq {
        filename: request.filename,
        mode: request.mode,
        options: request
            .options
            .into_iter()
            .map(|(key, value)| NativeTftpOption { key, value })
            .collect(),
    })
}

#[napi]
pub fn tftp_clamp_block_size(raw: Option<String>) -> u16 {
    portix_core::tftp::clamp_block_size(raw.as_deref())
}

#[napi]
pub fn tftp_clamp_window_size(raw: Option<String>) -> u16 {
    portix_core::tftp::clamp_window_size(raw.as_deref())
}

#[napi]
pub fn tftp_error_packet(code: u16, message: String) -> Buffer {
    portix_core::tftp::error_packet(code, &message).into()
}

#[napi]
pub fn tftp_data_packet(block: u16, payload: Buffer) -> Buffer {
    portix_core::tftp::data_packet(block, payload.as_ref()).into()
}

#[napi]
pub fn tftp_oack_packet(options: Vec<NativeTftpOption>) -> Buffer {
    let options = options
        .into_iter()
        .map(|option| (option.key, option.value))
        .collect::<Vec<_>>();
    portix_core::tftp::oack_packet(&options).into()
}
