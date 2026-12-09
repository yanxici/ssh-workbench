//! ZMODEM 协议封装。
//!
//! 这里不碰 Node / Electron / napi，也不直接做文件 IO：
//! 上层把入站字节喂进来，拿走 `to_server`、待落盘块与读文件请求。
//! 真正的网络/磁盘读写由调用方完成，因此同一套状态机可以跑在
//! Electron 主进程、CLI 或未来的原生 UI 里。
//!
//! 底层帧编解码（HEX/BIN16/BIN32、CRC、ZDLE 转义、ZRPOS 重传）
//! 复用 `zmodem2` 的 caller-driven 实现；本模块负责我们自己的
//! 握手嗅探、确认/跳过、多文件队列和进度所需的元数据。

mod codec;
mod engine;
mod session;
mod sniffer;
mod types;

#[cfg(test)]
mod tests_framing;
#[cfg(test)]
mod tests_rx;
#[cfg(test)]
mod tests_tx;

pub use session::ZmodemSession;
pub use types::{
    ZmodemEvent, ZmodemFeedResult, ZmodemFileChunk, ZmodemFileInfo, ZmodemReadRequest, ZmodemRole,
};

pub(crate) use codec::{crc16_xmodem, decode_name, hex_char, hex_value};
