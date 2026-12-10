//! Portix 的纯 Rust 核心库。
//!
//! 这里刻意不依赖 napi / Node / Electron：未来的原生 UI、CLI 或后台服务
//! 可以直接复用同一套实现。绑定层只做类型转换，不承载业务语义。

// 注：encoding 与 diff 已实测慢于 V8 且已被默认旁路，仅保留此注释供追溯历史
pub mod gzip_stream;
pub mod local_walk;
pub mod log_index;
pub mod cast_index;
pub mod net_scan;
pub mod pty;
pub mod recorder;
pub mod serial;
pub mod tftp;
pub mod text_range;
pub mod zip_ops;
pub mod zmodem;
pub(crate) mod zmodem_rx;

