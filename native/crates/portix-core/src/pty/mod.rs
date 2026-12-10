//! 本地终端 PTY 核心：Shell 探测与跨平台伪终端会话。
//!
//! 本模块纯 Rust 实现，不依赖 Node / Electron / napi。

mod session;
mod shells;

pub use session::PtySession;
pub use shells::{list_shells, LocalShellInfo};

#[cfg(test)]
mod tests;
