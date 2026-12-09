use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serialport::SerialPort;

use super::types::{data_bits, flow_control, parity, stop_bits, SerialConfig, SerialEvent};

const READ_TIMEOUT_MS: u64 = 50;
const READ_BUFFER_BYTES: usize = 16 * 1024;

fn map_open_error(path: &str, err: serialport::Error) -> String {
    match err.kind {
        serialport::ErrorKind::NoDevice => format!(
            "打开串口 {path} 失败：设备不存在或已被其他程序占用。请确认设备已连接，并在连接设置中重新选择端口。"
        ),
        serialport::ErrorKind::InvalidInput => {
            format!("打开串口 {path} 失败：串口参数不受驱动支持（{}）。", err.description)
        }
        _ => format!("打开串口 {path} 失败：{}", err.description),
    }
}

/// 一个已打开的串口。
///
/// 读线程只在 `reader` 上阻塞，写/控制信号走独立的 `writer` 克隆。
/// 短读超时让 `close()` 能在 100ms 内唤醒退出，不依赖取消系统调用。
pub struct NativeSerialPort {
    writer: Mutex<Option<Box<dyn SerialPort>>>,
    stop: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
}

impl NativeSerialPort {
    pub fn open<F>(config: SerialConfig, mut on_event: F) -> Result<Self, String>
    where
        F: FnMut(SerialEvent) + Send + 'static,
    {
        if config.path.trim().is_empty() {
            return Err("未选择串口".to_string());
        }
        let builder = serialport::new(&config.path, config.baud_rate)
            .data_bits(data_bits(config.data_bits)?)
            .stop_bits(stop_bits(config.stop_bits)?)
            .parity(parity(&config.parity)?)
            .flow_control(flow_control(&config.flow_control)?)
            .timeout(Duration::from_millis(READ_TIMEOUT_MS));
        let port = builder
            .open()
            .map_err(|err| map_open_error(&config.path, err))?;
        let mut reader = port
            .try_clone()
            .map_err(|err| format!("打开串口 {} 的读通道失败：{}", config.path, err.description))?;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_reader = stop.clone();
        let reader_thread = thread::Builder::new()
            .name("portix-serial-read".to_string())
            .spawn(move || {
                let mut buf = vec![0u8; READ_BUFFER_BYTES];
                loop {
                    if stop_reader.load(Ordering::Relaxed) {
                        break;
                    }
                    match reader.read(&mut buf) {
                        Ok(0) => {}
                        Ok(n) => on_event(SerialEvent::Data(buf[..n].to_vec())),
                        Err(err)
                            if matches!(
                                err.kind(),
                                ErrorKind::TimedOut
                                    | ErrorKind::WouldBlock
                                    | ErrorKind::Interrupted
                            ) => {}
                        Err(err) => {
                            if !stop_reader.load(Ordering::Relaxed) {
                                on_event(SerialEvent::Error(format!(
                                    "串口读取失败：{err}。设备可能已拔出。"
                                )));
                                on_event(SerialEvent::Closed);
                            }
                            break;
                        }
                    }
                }
            })
            .map_err(|err| format!("创建串口读线程失败：{err}"))?;

        Ok(Self {
            writer: Mutex::new(Some(port)),
            stop,
            reader: Some(reader_thread),
        })
    }

    pub fn write(&self, bytes: &[u8]) -> Result<(), String> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "串口写句柄已失效".to_string())?;
        let port = guard.as_mut().ok_or_else(|| "串口已关闭".to_string())?;
        port.write_all(bytes)
            .map_err(|err| format!("串口写入失败：{err}"))
    }

    pub fn set_signals(&self, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        let port = guard.as_mut().ok_or_else(|| "串口已关闭".to_string())?;
        if let Some(level) = dtr {
            port.write_data_terminal_ready(level)
                .map_err(|err| format!("设置 DTR 失败：{err}"))?;
        }
        if let Some(level) = rts {
            port.write_request_to_send(level)
                .map_err(|err| format!("设置 RTS 失败：{err}"))?;
        }
        Ok(())
    }

    pub fn set_break(&self, active: bool) -> Result<(), String> {
        let guard = self
            .writer
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        let port = guard.as_ref().ok_or_else(|| "串口已关闭".to_string())?;
        if active {
            port.set_break().map_err(|err| format!("发送 BREAK 失败：{err}"))
        } else {
            port.clear_break()
                .map_err(|err| format!("释放 BREAK 失败：{err}"))
        }
    }

    pub fn set_baud_rate(&self, baud_rate: u32) -> Result<u32, String> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| "串口控制句柄已失效".to_string())?;
        let port = guard.as_mut().ok_or_else(|| "串口已关闭".to_string())?;
        port.set_baud_rate(baud_rate)
            .map_err(|err| format!("切换波特率失败：{err}"))?;
        port.baud_rate()
            .map_err(|err| format!("读取实际波特率失败：{err}"))
    }

    pub fn close(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Ok(mut guard) = self.writer.lock() {
            guard.take();
        }
        if let Some(handle) = self.reader.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for NativeSerialPort {
    fn drop(&mut self) {
        self.close();
    }
}
