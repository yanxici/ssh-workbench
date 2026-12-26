//! 串口核心：端口枚举、异步句柄与热插拔通知。
//!
//! 这里不依赖 Node / Electron / napi。Windows 的端口身份补全和
//! `CM_Register_Notification` 都封装在本模块内，绑定层只做类型转换。

mod hotplug;
#[cfg(not(windows))]
mod port;
#[cfg(windows)]
mod windows_dcb;
#[cfg(windows)]
mod windows_io;
#[cfg(windows)]
mod windows_port;
mod types;
#[cfg(windows)]
mod windows_meta;

pub use hotplug::SerialHotplugWatcher;
#[cfg(not(windows))]
pub use port::NativeSerialPort;
#[cfg(windows)]
pub use windows_port::NativeSerialPort;
pub use types::{list_ports, ports_fingerprint, SerialConfig, SerialEvent, SerialPortMeta};

#[cfg(test)]
mod tests;
