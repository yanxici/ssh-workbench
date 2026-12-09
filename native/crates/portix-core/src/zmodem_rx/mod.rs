//! 纯 Rust ZMODEM 流式接收状态机。
//!
//! 为什么把接收端从 `zmodem2::Receiver` 拆出来：
//! 1. `zmodem2 0.7.3` 只在 `ZSINIT` 里跳过 `ZHEX` 头的 `\r\n\x11` 尾缀，
//!    遇到 `ZHEX ZFILE` / `ZHEX ZDATA`（如 `lab-sftp-server` 与部分老式 `sz`）
//!    会把尾缀喂进数据子包并报 `unexpected CRC-16`；
//! 2. `zmodem2` 的静态子包缓冲只有 1024 字节，收到 `sz -8` / 8KB 子包会直接 `OutOfMemory`。
//!
//! 本模块使用 `Vec` 缓冲把单子包上限放宽到 64KB，统一跳过所有带子包的 `ZHEX`
//! 头尾缀，并维持完全相同的 caller-driven 背压与恢复语义（发送端仍复用 `zmodem2::Sender`）。

mod header;
mod protocol;
mod receiver;
mod subpacket;

pub(crate) use protocol::{RxAction, RxEvent};
pub(crate) use receiver::StreamReceiver;
