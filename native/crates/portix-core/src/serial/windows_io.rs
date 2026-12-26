//! Windows Overlapped 串口事件驱动读取循环（0 Hz 空闲轮询 + 取消排空保护）。
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

use windows_sys::Win32::Devices::Communication::WaitCommEvent;
use windows_sys::Win32::Foundation::{
    ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, GetLastError, WAIT_OBJECT_0,
};
use windows_sys::Win32::Storage::FileSystem::ReadFile;
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult};
use windows_sys::Win32::System::Threading::{INFINITE, ResetEvent, WaitForMultipleObjects};

use super::types::SerialEvent;
use super::windows_dcb::{
    OwnedHandles, clear_comm_errors, overlapped_with_event, should_check_comm_errors,
};

const READ_BUFFER_BYTES: usize = 16 * 1024;

fn drain_available_rx(
    handles: &OwnedHandles,
    stop: &AtomicBool,
    buf: &mut [u8],
    on_event: &mut impl FnMut(SerialEvent),
) -> Result<(), Option<io::Error>> {
    loop {
        if stop.load(Ordering::Acquire) {
            return Err(None);
        }
        // SAFETY: `read_event` 为 `handles` 持有的有效手动重置事件。
        unsafe {
            ResetEvent(handles.read_event.raw());
        }
        let mut ov = overlapped_with_event(handles.read_event.raw());
        let mut read_n = 0u32;
        // SAFETY: `buf` 与 `ov` 存活至下方异步等待或取消排空结束。
        let ok = unsafe {
            ReadFile(
                handles.port.raw(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut read_n,
                &mut ov,
            )
        };
        if ok != 0 {
            if read_n == 0 {
                return Ok(());
            }
            on_event(SerialEvent::Data(buf[..read_n as usize].to_vec()));
            continue;
        }
        let code = unsafe { GetLastError() };
        match code {
            ERROR_IO_PENDING => {
                let wait_handles = [handles.read_event.raw(), handles.stop_event.raw()];
                // SAFETY: 两个事件句柄由 `Arc<OwnedHandles>` 保活。
                let wait =
                    unsafe { WaitForMultipleObjects(2, wait_handles.as_ptr(), 0, INFINITE) };
                if wait == WAIT_OBJECT_0 {
                    if unsafe { GetOverlappedResult(handles.port.raw(), &ov, &mut read_n, 0) } == 0
                    {
                        let res_code = unsafe { GetLastError() };
                        if res_code == ERROR_OPERATION_ABORTED && stop.load(Ordering::Acquire) {
                            return Err(None);
                        }
                        return Err(Some(io::Error::from_raw_os_error(res_code as i32)));
                    }
                    if read_n == 0 {
                        return Ok(());
                    }
                    on_event(SerialEvent::Data(buf[..read_n as usize].to_vec()));
                } else {
                    // SAFETY: 取消本次栈上重叠读取并阻塞等待内核释放 `ov`，防悬垂写入。
                    unsafe {
                        CancelIoEx(handles.port.raw(), &ov);
                        let _ = GetOverlappedResult(handles.port.raw(), &ov, &mut read_n, 1);
                    }
                    if wait == WAIT_OBJECT_0 + 1 {
                        return Err(None);
                    }
                    return Err(Some(io::Error::last_os_error()));
                }
            }
            ERROR_OPERATION_ABORTED if stop.load(Ordering::Acquire) => return Err(None),
            _ => return Err(Some(io::Error::from_raw_os_error(code as i32))),
        }
    }
}

fn emit_read_error(stop: &AtomicBool, err: &io::Error, on_event: &mut impl FnMut(SerialEvent)) {
    if !stop.load(Ordering::Acquire) {
        on_event(SerialEvent::Error(format!(
            "串口读取失败：{err}。设备可能已拔出。"
        )));
        on_event(SerialEvent::Closed);
    }
}

pub(super) fn reader_loop(
    handles: Arc<OwnedHandles>,
    stop: Arc<AtomicBool>,
    mut on_event: impl FnMut(SerialEvent),
) {
    let mut buf = vec![0u8; READ_BUFFER_BYTES];
    loop {
        if stop.load(Ordering::Acquire) {
            break;
        }
        if let Err(err_opt) = drain_available_rx(&handles, &stop, &mut buf, &mut on_event) {
            if let Some(err) = err_opt {
                emit_read_error(&stop, &err, &mut on_event);
            }
            break;
        }
        if stop.load(Ordering::Acquire) {
            break;
        }
        unsafe {
            ResetEvent(handles.wait_event.raw());
        }
        let mut evt_mask = 0u32;
        let mut ov = overlapped_with_event(handles.wait_event.raw());
        let ok = unsafe { WaitCommEvent(handles.port.raw(), &mut evt_mask, &mut ov) };
        if ok != 0 {
            if should_check_comm_errors(evt_mask) {
                if let Err(err) = clear_comm_errors(handles.port.raw()) {
                    emit_read_error(&stop, &err, &mut on_event);
                    break;
                }
                if evt_mask == 0 {
                    thread::sleep(std::time::Duration::from_millis(1));
                }
            }
            continue;
        }
        let code = unsafe { GetLastError() };
        match code {
            ERROR_IO_PENDING => {
                let wait_handles = [handles.wait_event.raw(), handles.stop_event.raw()];
                let wait =
                    unsafe { WaitForMultipleObjects(2, wait_handles.as_ptr(), 0, INFINITE) };
                if wait == WAIT_OBJECT_0 {
                    let mut dummy = 0u32;
                    if unsafe { GetOverlappedResult(handles.port.raw(), &ov, &mut dummy, 0) } == 0 {
                        let res_code = unsafe { GetLastError() };
                        if res_code == ERROR_OPERATION_ABORTED && stop.load(Ordering::Acquire) {
                            break;
                        }
                        let err = io::Error::from_raw_os_error(res_code as i32);
                        emit_read_error(&stop, &err, &mut on_event);
                        break;
                    }
                    if should_check_comm_errors(evt_mask) {
                        if let Err(err) = clear_comm_errors(handles.port.raw()) {
                            emit_read_error(&stop, &err, &mut on_event);
                            break;
                        }
                        if evt_mask == 0 {
                            thread::sleep(std::time::Duration::from_millis(1));
                        }
                    }
                } else {
                    let mut dummy = 0u32;
                    unsafe {
                        CancelIoEx(handles.port.raw(), &ov);
                        let _ = GetOverlappedResult(handles.port.raw(), &ov, &mut dummy, 1);
                    }
                    if wait != WAIT_OBJECT_0 + 1 {
                        let err = io::Error::last_os_error();
                        emit_read_error(&stop, &err, &mut on_event);
                    }
                    break;
                }
            }
            ERROR_OPERATION_ABORTED if stop.load(Ordering::Acquire) => break,
            _ => {
                let err = io::Error::from_raw_os_error(code as i32);
                emit_read_error(&stop, &err, &mut on_event);
                break;
            }
        }
    }
}
