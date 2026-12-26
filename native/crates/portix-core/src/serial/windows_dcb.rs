//! Windows 串口路径归一化、DCB 位域配置、RAII 句柄封装与错误映射。
use std::io;
use std::ptr::null;

use windows_sys::Win32::Devices::Communication::{
    COMMTIMEOUTS, COMSTAT, ClearCommError, DCB, EV_ERR, EV_RXCHAR, EVENPARITY, GetCommState,
    NOPARITY, ODDPARITY, ONESTOPBIT, SetCommMask, SetCommState, SetCommTimeouts, SetupComm,
    TWOSTOPBITS,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, GetLastError, HANDLE,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Threading::CreateEventW;

use super::types::{data_bits, flow_control, parity, stop_bits, SerialConfig};

pub(super) const DRIVER_QUEUE_BYTES: u32 = 64 * 1024;
const ERROR_INVALID_PARAMETER: u32 = 87;

// DCB._bitfield 位布局（winbase.h）
pub(super) const DCB_F_BINARY: u32 = 1 << 0;
pub(super) const DCB_F_PARITY: u32 = 1 << 1;
pub(super) const DCB_F_OUTX_CTS_FLOW: u32 = 1 << 2;
pub(super) const DCB_F_OUTX_DSR_FLOW: u32 = 1 << 3;
pub(super) const DCB_DTR_SHIFT: u32 = 4;
pub(super) const DCB_DTR_MASK: u32 = 0b11 << DCB_DTR_SHIFT;
pub(super) const DCB_DTR_CONTROL_ENABLE: u32 = 1;
pub(super) const DCB_F_DSR_SENSITIVITY: u32 = 1 << 6;
pub(super) const DCB_F_OUTX: u32 = 1 << 8;
pub(super) const DCB_F_INX: u32 = 1 << 9;
pub(super) const DCB_F_ERROR_CHAR: u32 = 1 << 10;
pub(super) const DCB_F_NULL: u32 = 1 << 11;
pub(super) const DCB_RTS_SHIFT: u32 = 12;
pub(super) const DCB_RTS_MASK: u32 = 0b11 << DCB_RTS_SHIFT;
pub(super) const DCB_RTS_CONTROL_ENABLE: u32 = 1;
pub(super) const DCB_RTS_CONTROL_HANDSHAKE: u32 = 2;
pub(super) const DCB_F_ABORT_ON_ERROR: u32 = 1 << 14;
pub(super) const DCB_XON_CHAR: u8 = 0x11;
pub(super) const DCB_XOFF_CHAR: u8 = 0x13;
pub(super) const DEFAULT_XON_LIM: u16 = 2048;
pub(super) const DEFAULT_XOFF_LIM: u16 = 512;

/// 规范化 Win32 串口设备路径（`COM10+` 必须带 `\\.\` 前缀）。
pub(super) fn normalize_device_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with(r"\\.\") {
        trimmed.to_owned()
    } else {
        format!(r"\\.\{trimmed}")
    }
}

pub(super) fn configure_dcb_bitfield(base: u32, use_parity: bool, flow: &str) -> u32 {
    let mut bits = base | DCB_F_BINARY;
    bits &= !(DCB_F_PARITY
        | DCB_F_OUTX_CTS_FLOW
        | DCB_F_OUTX_DSR_FLOW
        | DCB_F_DSR_SENSITIVITY
        | DCB_F_OUTX
        | DCB_F_INX
        | DCB_F_ERROR_CHAR
        | DCB_F_NULL
        | DCB_F_ABORT_ON_ERROR
        | DCB_DTR_MASK
        | DCB_RTS_MASK);
    if use_parity {
        bits |= DCB_F_PARITY;
    }
    bits |= DCB_DTR_CONTROL_ENABLE << DCB_DTR_SHIFT;
    match flow.to_ascii_lowercase().as_str() {
        "hardware" => {
            bits |= DCB_F_OUTX_CTS_FLOW;
            bits |= DCB_RTS_CONTROL_HANDSHAKE << DCB_RTS_SHIFT;
        }
        "software" => {
            bits |= DCB_F_OUTX | DCB_F_INX;
            bits |= DCB_RTS_CONTROL_ENABLE << DCB_RTS_SHIFT;
        }
        _ => {
            bits |= DCB_RTS_CONTROL_ENABLE << DCB_RTS_SHIFT;
        }
    }
    bits
}

/// 同步配置 DCB 流控位域及软件流控所需的 XON/XOFF 字符与缓冲区阈值。
pub(super) fn configure_dcb_flow(dcb: &mut DCB, use_parity: bool, flow: &str) {
    dcb._bitfield = configure_dcb_bitfield(dcb._bitfield, use_parity, flow);
    if flow.eq_ignore_ascii_case("software") {
        dcb.XonChar = DCB_XON_CHAR as _;
        dcb.XoffChar = DCB_XOFF_CHAR as _;
        if dcb.XonLim == 0 {
            dcb.XonLim = DEFAULT_XON_LIM;
        }
        if dcb.XoffLim == 0 {
            dcb.XoffLim = DEFAULT_XOFF_LIM;
        }
    }
}

pub(super) struct OwnedHandle(pub(super) HANDLE);

impl OwnedHandle {
    pub(super) fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            // SAFETY: 每个非空句柄均由 `OwnedHandle` 独占所有权且仅关闭一次。
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

// 字段顺序保证事件句柄先于底层串口句柄释放。
pub(super) struct OwnedHandles {
    pub(super) stop_event: OwnedHandle,
    pub(super) write_event: OwnedHandle,
    pub(super) read_event: OwnedHandle,
    pub(super) wait_event: OwnedHandle,
    pub(super) port: OwnedHandle,
}

// SAFETY: Win32 句柄为进程级内核对象引用，读写与控制分别使用独立 OVERLAPPED 和互斥锁。
unsafe impl Send for OwnedHandles {}
// SAFETY: 所有并发访问均通过 `write_lock`/`ctrl_lock` 与独立事件隔离，并由 `Arc` 维持生命周期。
unsafe impl Sync for OwnedHandles {}

pub(super) fn create_manual_event() -> Result<OwnedHandle, String> {
    // SAFETY: 匿名手动重置、初始未触发事件。
    let evt = unsafe { CreateEventW(null(), 1, 0, null()) };
    if evt.is_null() {
        let err = io::Error::last_os_error();
        return Err(format!("创建串口异步事件失败：{err}"));
    }
    Ok(OwnedHandle(evt))
}

pub(super) fn map_open_error(path: &str, code: u32) -> String {
    let os_err = io::Error::from_raw_os_error(code as i32);
    match code {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => format!(
            "打开串口 {path} 失败：设备不存在或已被其他程序占用。请确认设备已连接，并在连接设置中重新选择端口。"
        ),
        ERROR_INVALID_PARAMETER => {
            format!("打开串口 {path} 失败：串口参数不受驱动支持（{os_err}）。")
        }
        _ => format!("打开串口 {path} 失败：{os_err}"),
    }
}

pub(super) fn apply_serial_config(port: HANDLE, config: &SerialConfig) -> Result<(), String> {
    let bits = data_bits(config.data_bits)?;
    let stops = stop_bits(config.stop_bits)?;
    let par = parity(&config.parity)?;
    let _flow = flow_control(&config.flow_control)?;

    let mut dcb = DCB {
        DCBlength: std::mem::size_of::<DCB>() as u32,
        ..Default::default()
    };
    // SAFETY: `port` 为有效已打开串口句柄，`dcb.DCBlength` 已初始化。
    if unsafe { GetCommState(port, &mut dcb) } == 0 {
        let code = unsafe { GetLastError() };
        return Err(map_open_error(&config.path, code));
    }
    dcb.BaudRate = config.baud_rate;
    dcb.ByteSize = match bits {
        serialport::DataBits::Five => 5,
        serialport::DataBits::Six => 6,
        serialport::DataBits::Seven => 7,
        serialport::DataBits::Eight => 8,
    };
    dcb.StopBits = match stops {
        serialport::StopBits::One => ONESTOPBIT,
        serialport::StopBits::Two => TWOSTOPBITS,
    };
    dcb.Parity = match par {
        serialport::Parity::None => NOPARITY,
        serialport::Parity::Even => EVENPARITY,
        serialport::Parity::Odd => ODDPARITY,
    };
    configure_dcb_flow(
        &mut dcb,
        !matches!(par, serialport::Parity::None),
        &config.flow_control,
    );
    // SAFETY: `port` 有效且 `dcb` 源自 `GetCommState`。
    if unsafe { SetCommState(port, &dcb) } == 0 {
        let code = unsafe { GetLastError() };
        return Err(map_open_error(&config.path, code));
    }
    // 非阻塞排空超时：空闲等待完全由 `WaitCommEvent` 承担（0 Hz 唤醒）。
    let timeouts = COMMTIMEOUTS {
        ReadIntervalTimeout: u32::MAX,
        ReadTotalTimeoutMultiplier: 0,
        ReadTotalTimeoutConstant: 0,
        WriteTotalTimeoutMultiplier: 0,
        WriteTotalTimeoutConstant: 0,
    };
    // SAFETY: `port` 有效且 `timeouts` 已完整初始化。
    if unsafe { SetCommTimeouts(port, &timeouts) } == 0 {
        let code = unsafe { GetLastError() };
        return Err(map_open_error(&config.path, code));
    }
    // SAFETY: 尽力调大驱动收发队列；部分虚拟串口驱动不支持时静默忽略。
    unsafe {
        SetupComm(port, DRIVER_QUEUE_BYTES, DRIVER_QUEUE_BYTES);
    }
    // SAFETY: 注册 RX 到达与线路错误通知，实现事件驱动零轮询。
    if unsafe { SetCommMask(port, EV_RXCHAR | EV_ERR) } == 0 {
        let code = unsafe { GetLastError() };
        return Err(map_open_error(&config.path, code));
    }
    Ok(())
}

pub(super) fn overlapped_with_event(event: HANDLE) -> OVERLAPPED {
    OVERLAPPED {
        hEvent: event,
        ..Default::default()
    }
}

pub(super) fn clear_comm_errors(port: HANDLE) -> io::Result<()> {
    let mut errors = 0u32;
    let mut stat = COMSTAT::default();
    // SAFETY: `port` 有效，`errors` 与 `stat` 为有效可写内存。
    if unsafe { ClearCommError(port, &mut errors, &mut stat) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// 在取消栈上重叠 I/O 并等待内核释放 `ov` 之前先捕获 `WaitForMultipleObjects` 失败错误码，
/// 避免 `CancelIoEx` / `GetOverlappedResult` 覆写线程 `GetLastError()`。
///
/// # Safety
/// 调用方必须保证 `ov` 在本次调用返回前始终有效，且对应当前 `port` 上一次未完成重叠 I/O。
pub(super) unsafe fn cancel_overlapped_preserving_error(
    port: HANDLE,
    ov: &OVERLAPPED,
    transferred: &mut u32,
) -> io::Error {
    let wait_err = io::Error::last_os_error();
    unsafe {
        CancelIoEx(port, ov);
        let _ = GetOverlappedResult(port, ov, transferred, 1);
    }
    wait_err
}

pub(super) fn should_check_comm_errors(evt_mask: u32) -> bool {
    (evt_mask & EV_ERR) != 0 || evt_mask == 0
}
