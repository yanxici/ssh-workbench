//! Windows 原生 `FILE_FLAG_OVERLAPPED` 异步串口引擎。
//!
//! 读写、控制信号（DTR/RTS/BREAK/波特率）与关闭互不阻塞，读循环由 `windows_io` 承担
//! 以实现空闲 0 Hz 零轮询，句柄生命周期由 `windows_dcb::OwnedHandle` 自动托管。

use std::io;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};

use windows_sys::Win32::Devices::Communication::{
    CLRDTR, CLRRTS, ClearCommBreak, DCB, EscapeCommFunction, GetCommState, SETDTR, SETRTS,
    SetCommBreak, SetCommState,
};
use windows_sys::Win32::Foundation::{
    ERROR_IO_PENDING, GENERIC_READ, GENERIC_WRITE, GetLastError, INVALID_HANDLE_VALUE,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, WriteFile,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult};
use windows_sys::Win32::System::Threading::{ResetEvent, SetEvent, WaitForMultipleObjects};

use super::types::{data_bits, flow_control, parity, stop_bits, SerialConfig, SerialEvent};
use super::windows_dcb::{
    OwnedHandle, OwnedHandles, apply_serial_config, cancel_overlapped_preserving_error,
    create_manual_event, map_open_error, normalize_device_path, overlapped_with_event,
};
use super::windows_io::reader_loop;

const WRITE_WAIT_TIMEOUT_MS: u32 = 5_000;

/// Windows 重叠异步串口句柄：读/写/控制/关闭完全解耦且空闲零轮询。
pub struct NativeSerialPort {
    handles: RwLock<Option<Arc<OwnedHandles>>>,
    write_lock: Mutex<()>,
    ctrl_lock: Mutex<()>,
    stop: Arc<AtomicBool>,
    reader: Mutex<Option<JoinHandle<()>>>,
}

impl NativeSerialPort {
    pub fn open<F>(config: SerialConfig, on_event: F) -> Result<Self, String>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        if config.path.trim().is_empty() {
            return Err("未选择串口".to_string());
        }
        data_bits(config.data_bits)?;
        stop_bits(config.stop_bits)?;
        parity(&config.parity)?;
        flow_control(&config.flow_control)?;

        let device_path = normalize_device_path(&config.path);
        let wide: Vec<u16> = device_path.encode_utf16().chain(Some(0)).collect();
        // SAFETY: `wide` 为 NUL 结尾 UTF-16；请求独占重叠读写句柄。
        let raw_port = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
                null_mut(),
            )
        };
        if raw_port == INVALID_HANDLE_VALUE {
            let code = unsafe { GetLastError() };
            return Err(map_open_error(&config.path, code));
        }
        // 立即交给 RAII 托管，后续任何事件创建或配置失败都会自动 CloseHandle。
        let port = OwnedHandle(raw_port);
        let wait_event = create_manual_event()?;
        let read_event = create_manual_event()?;
        let write_event = create_manual_event()?;
        let stop_event = create_manual_event()?;
        let handles = Arc::new(OwnedHandles {
            stop_event,
            write_event,
            read_event,
            wait_event,
            port,
        });
        apply_serial_config(handles.port.raw(), &config)?;

        let stop = Arc::new(AtomicBool::new(false));
        let reader_handles = Arc::clone(&handles);
        let reader_stop = Arc::clone(&stop);
        let reader_thread = thread::Builder::new()
            .name("portix-serial-read".to_string())
            .spawn(move || reader_loop(reader_handles, reader_stop, on_event))
            .map_err(|err| format!("创建串口读线程失败：{err}"))?;

        Ok(Self {
            handles: RwLock::new(Some(handles)),
            write_lock: Mutex::new(()),
            ctrl_lock: Mutex::new(()),
            stop,
            reader: Mutex::new(Some(reader_thread)),
        })
    }

    fn clone_handles(&self) -> Result<Arc<OwnedHandles>, String> {
        let guard = self
            .handles
            .read()
            .map_err(|_| "串口句柄已失效".to_string())?;
        guard
            .as_ref()
            .cloned()
            .ok_or_else(|| "串口已关闭".to_string())
    }

    pub fn write(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() {
            return Ok(());
        }
        let handles = self.clone_handles()?;
        let _guard = self
            .write_lock
            .lock()
            .map_err(|_| "串口写句柄已失效".to_string())?;
        let mut offset = 0usize;
        while offset < bytes.len() {
            if self.stop.load(Ordering::Acquire) {
                return Err("串口已关闭".to_string());
            }
            unsafe {
                ResetEvent(handles.write_event.raw());
            }
            let slice = &bytes[offset..];
            let chunk_len = slice.len().min(u32::MAX as usize) as u32;
            let mut ov = overlapped_with_event(handles.write_event.raw());
            let mut written = 0u32;
            let ok = unsafe {
                WriteFile(
                    handles.port.raw(),
                    slice.as_ptr(),
                    chunk_len,
                    &mut written,
                    &mut ov,
                )
            };
            if ok != 0 {
                if written == 0 {
                    return Err("串口写入失败：底层返回 0 字节".to_string());
                }
                offset += written as usize;
                continue;
            }
            let code = unsafe { GetLastError() };
            if code != ERROR_IO_PENDING {
                let err = io::Error::from_raw_os_error(code as i32);
                return Err(format!("串口写入失败：{err}"));
            }
            let wait_handles = [handles.write_event.raw(), handles.stop_event.raw()];
            let wait = unsafe {
                WaitForMultipleObjects(2, wait_handles.as_ptr(), 0, WRITE_WAIT_TIMEOUT_MS)
            };
            if wait == WAIT_OBJECT_0 {
                if unsafe { GetOverlappedResult(handles.port.raw(), &ov, &mut written, 0) } == 0 {
                    let err = io::Error::last_os_error();
                    return Err(format!("串口写入失败：{err}"));
                }
                if written == 0 {
                    return Err("串口写入失败：底层返回 0 字节".to_string());
                }
                offset += written as usize;
            } else {
                let wait_err = unsafe {
                    cancel_overlapped_preserving_error(handles.port.raw(), &ov, &mut written)
                };
                if wait == WAIT_OBJECT_0 + 1 {
                    return Err("串口已关闭".to_string());
                }
                if wait == WAIT_TIMEOUT {
                    return Err("串口写入超时".to_string());
                }
                return Err(format!("串口写入失败：{wait_err}"));
            }
        }
        Ok(())
    }

    pub fn set_signals(&self, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
        let handles = self.clone_handles()?;
        let _guard = self
            .ctrl_lock
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        if let Some(level) = dtr {
            let cmd = if level { SETDTR } else { CLRDTR };
            if unsafe { EscapeCommFunction(handles.port.raw(), cmd) } == 0 {
                let err = io::Error::last_os_error();
                return Err(format!("设置 DTR 失败：{err}"));
            }
        }
        if let Some(level) = rts {
            let cmd = if level { SETRTS } else { CLRRTS };
            if unsafe { EscapeCommFunction(handles.port.raw(), cmd) } == 0 {
                let err = io::Error::last_os_error();
                return Err(format!("设置 RTS 失败：{err}"));
            }
        }
        Ok(())
    }

    pub fn set_break(&self, active: bool) -> Result<(), String> {
        let handles = self.clone_handles()?;
        let _guard = self
            .ctrl_lock
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        if active {
            if unsafe { SetCommBreak(handles.port.raw()) } == 0 {
                let err = io::Error::last_os_error();
                return Err(format!("发送 BREAK 失败：{err}"));
            }
        } else if unsafe { ClearCommBreak(handles.port.raw()) } == 0 {
            let err = io::Error::last_os_error();
            return Err(format!("释放 BREAK 失败：{err}"));
        }
        Ok(())
    }

    pub fn set_baud_rate(&self, baud_rate: u32) -> Result<u32, String> {
        let handles = self.clone_handles()?;
        let _guard = self
            .ctrl_lock
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        let mut dcb = DCB {
            DCBlength: std::mem::size_of::<DCB>() as u32,
            ..Default::default()
        };
        if unsafe { GetCommState(handles.port.raw(), &mut dcb) } == 0 {
            let err = io::Error::last_os_error();
            return Err(format!("切换波特率失败：{err}"));
        }
        dcb.BaudRate = baud_rate;
        if unsafe { SetCommState(handles.port.raw(), &dcb) } == 0 {
            let err = io::Error::last_os_error();
            return Err(format!("切换波特率失败：{err}"));
        }
        if unsafe { GetCommState(handles.port.raw(), &mut dcb) } == 0 {
            let err = io::Error::last_os_error();
            return Err(format!("读取实际波特率失败：{err}"));
        }
        Ok(dcb.BaudRate)
    }

    pub fn close(&self) {
        self.stop.store(true, Ordering::Release);
        let handles = self.handles.read().ok().and_then(|g| g.clone());
        if let Some(ref handles) = handles {
            // 在拿写/控制锁之前先发终止信号并取消挂起 I/O，确保毫秒级唤醒退出。
            unsafe {
                SetEvent(handles.stop_event.raw());
                CancelIoEx(handles.port.raw(), null());
            }
        }
        let reader = self.reader.lock().ok().and_then(|mut g| g.take());
        if let Some(handle) = reader {
            let _ = handle.join();
        }
        let _w = self.write_lock.lock();
        let _c = self.ctrl_lock.lock();
        if let Ok(mut guard) = self.handles.write() {
            guard.take();
        }
    }
}

impl Drop for NativeSerialPort {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::super::windows_dcb::*;
    use super::*;
    use windows_sys::Win32::Devices::Communication::{EV_ERR, EV_RXCHAR};

    #[test]
    fn normalizes_com_device_paths_for_high_ports() {
        assert_eq!(normalize_device_path("COM3"), r"\\.\COM3");
        assert_eq!(normalize_device_path(" COM12 "), r"\\.\COM12");
        assert_eq!(normalize_device_path(r"\\.\COM12"), r"\\.\COM12");
    }

    #[test]
    fn dcb_bitfield_sets_flow_control_and_parity_flags() {
        let none = configure_dcb_bitfield(0, false, "none");
        assert_ne!(none & DCB_F_BINARY, 0);
        assert_eq!(none & DCB_F_PARITY, 0);
        assert_eq!(none & DCB_F_OUTX_CTS_FLOW, 0);
        assert_eq!((none & DCB_RTS_MASK) >> DCB_RTS_SHIFT, DCB_RTS_CONTROL_ENABLE);

        let hw = configure_dcb_bitfield(DCB_F_OUTX | DCB_F_INX, true, "hardware");
        assert_ne!(hw & DCB_F_PARITY, 0);
        assert_ne!(hw & DCB_F_OUTX_CTS_FLOW, 0);
        assert_eq!(hw & (DCB_F_OUTX | DCB_F_INX), 0);
        assert_eq!((hw & DCB_RTS_MASK) >> DCB_RTS_SHIFT, DCB_RTS_CONTROL_HANDSHAKE);

        let sw = configure_dcb_bitfield(DCB_F_OUTX_CTS_FLOW, false, "software");
        assert_eq!(sw & DCB_F_OUTX_CTS_FLOW, 0);
        assert_eq!(sw & (DCB_F_OUTX | DCB_F_INX), DCB_F_OUTX | DCB_F_INX);
        assert_eq!((sw & DCB_RTS_MASK) >> DCB_RTS_SHIFT, DCB_RTS_CONTROL_ENABLE);

        let dirty = DCB_F_OUTX_DSR_FLOW
            | DCB_F_DSR_SENSITIVITY
            | DCB_F_ERROR_CHAR
            | DCB_F_NULL
            | DCB_F_ABORT_ON_ERROR;
        let cleaned = configure_dcb_bitfield(dirty, false, "none");
        assert_eq!(cleaned & dirty, 0);
        assert!(should_check_comm_errors(0));
        assert!(should_check_comm_errors(EV_ERR));
        assert!(!should_check_comm_errors(EV_RXCHAR));
    }

    #[test]
    fn software_flow_control_sets_xon_xoff_chars_and_default_limits() {
        let mut zero_dcb = DCB::default();
        configure_dcb_flow(&mut zero_dcb, false, "software");
        assert_eq!(zero_dcb._bitfield & (DCB_F_OUTX | DCB_F_INX), DCB_F_OUTX | DCB_F_INX);
        assert_eq!(zero_dcb.XonChar as u8, 0x11);
        assert_eq!(zero_dcb.XoffChar as u8, 0x13);
        assert_eq!(zero_dcb.XonLim, DEFAULT_XON_LIM);
        assert_eq!(zero_dcb.XoffLim, DEFAULT_XOFF_LIM);

        // 驱动已给出非零阈值时保留原阈值，仍确保 XonChar/XoffChar 正确
        let mut custom_dcb = DCB {
            XonLim: 4096,
            XoffLim: 1024,
            ..Default::default()
        };
        configure_dcb_flow(&mut custom_dcb, true, "SOFTWARE");
        assert_eq!(custom_dcb.XonChar as u8, 0x11);
        assert_eq!(custom_dcb.XoffChar as u8, 0x13);
        assert_eq!(custom_dcb.XonLim, 4096);
        assert_eq!(custom_dcb.XoffLim, 1024);

        // 非 software 模式不覆写 XonChar/XoffChar/XonLim/XoffLim
        let mut none_dcb = DCB::default();
        configure_dcb_flow(&mut none_dcb, false, "none");
        assert_eq!(none_dcb.XonChar, 0);
        assert_eq!(none_dcb.XoffChar, 0);
        assert_eq!(none_dcb.XonLim, 0);
        assert_eq!(none_dcb.XoffLim, 0);
    }

    #[test]
    fn cancel_overlapped_preserves_wait_failed_error_before_cancel_io() {
        use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, SetLastError};

        let ov = overlapped_with_event(null_mut());
        let mut transferred = 0u32;
        // 模拟 WaitForMultipleObjects 刚设置完线程错误码后，CancelIoEx(null) 会将其覆盖为 ERROR_INVALID_HANDLE(6)
        unsafe { SetLastError(ERROR_ACCESS_DENIED) };
        let preserved =
            unsafe { cancel_overlapped_preserving_error(null_mut(), &ov, &mut transferred) };
        assert_eq!(preserved.raw_os_error(), Some(ERROR_ACCESS_DENIED as i32));
        // 证实若未提前捕获，后续线程错误码已被 CancelIoEx/GetOverlappedResult 覆写
        assert_ne!(
            io::Error::last_os_error().raw_os_error(),
            Some(ERROR_ACCESS_DENIED as i32)
        );
    }

    #[test]
    fn open_rejects_empty_and_missing_ports_cleanly_without_handle_leak() {
        let empty = SerialConfig {
            path: "   ".into(),
            baud_rate: 115200,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".into(),
            flow_control: "none".into(),
        };
        assert!(NativeSerialPort::open(empty, |_| {}).is_err());

        let missing = SerialConfig {
            path: "COM254".into(),
            baud_rate: 115200,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".into(),
            flow_control: "none".into(),
        };
        let err = NativeSerialPort::open(missing, |_| {}).err().expect("missing port must fail");
        assert!(err.contains("COM254"), "unexpected error: {err}");

        for _ in 0..32 {
            let evt = create_manual_event().expect("create_manual_event");
            assert!(!evt.raw().is_null());
        }
    }
}
