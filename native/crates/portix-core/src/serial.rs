//! 串口核心：端口枚举、异步句柄与热插拔通知。
//!
//! 这里不依赖 Node / Electron / napi。Windows 的端口身份补全和
//! `CM_Register_Notification` 都封装在本模块内，绑定层只做类型转换。

use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serialport::{
    DataBits, FlowControl, Parity, SerialPort, SerialPortType, StopBits,
};

const READ_TIMEOUT_MS: u64 = 50;
const READ_BUFFER_BYTES: usize = 16 * 1024;
#[cfg(not(windows))]
const POLL_INTERVAL: Duration = Duration::from_secs(2);
#[cfg(windows)]
const HOTPLUG_DEBOUNCE: Duration = Duration::from_millis(200);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SerialPortMeta {
    pub path: String,
    pub manufacturer: Option<String>,
    pub serial_number: Option<String>,
    pub pnp_id: Option<String>,
    pub location_id: Option<String>,
    pub product_id: Option<String>,
    pub vendor_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SerialConfig {
    pub path: String,
    pub baud_rate: u32,
    pub data_bits: u8,
    pub stop_bits: f64,
    pub parity: String,
    pub flow_control: String,
}

#[derive(Clone, Debug)]
pub enum SerialEvent {
    Data(Vec<u8>),
    Error(String),
    Closed,
}

fn data_bits(value: u8) -> Result<DataBits, String> {
    match value {
        5 => Ok(DataBits::Five),
        6 => Ok(DataBits::Six),
        7 => Ok(DataBits::Seven),
        8 => Ok(DataBits::Eight),
        _ => Err(format!("不支持的数据位：{value}（仅支持 5/6/7/8）")),
    }
}

fn stop_bits(value: f64) -> Result<StopBits, String> {
    if (value - 1.0).abs() < f64::EPSILON {
        Ok(StopBits::One)
    } else if (value - 2.0).abs() < f64::EPSILON {
        Ok(StopBits::Two)
    } else {
        Err(format!("不支持的停止位：{value}（Rust 串口核心仅支持 1/2）"))
    }
}

fn parity(value: &str) -> Result<Parity, String> {
    match value.to_ascii_lowercase().as_str() {
        "" | "none" => Ok(Parity::None),
        "even" => Ok(Parity::Even),
        "odd" => Ok(Parity::Odd),
        other => Err(format!("不支持的校验位：{other}（仅支持 none/even/odd）")),
    }
}

fn flow_control(value: &str) -> Result<FlowControl, String> {
    match value.to_ascii_lowercase().as_str() {
        "" | "none" => Ok(FlowControl::None),
        "hardware" => Ok(FlowControl::Hardware),
        "software" => Ok(FlowControl::Software),
        other => Err(format!(
            "不支持的流控：{other}（仅支持 none/hardware/software）"
        )),
    }
}

fn port_type_meta(info: &serialport::SerialPortInfo) -> SerialPortMeta {
    let mut meta = SerialPortMeta {
        path: info.port_name.clone(),
        ..SerialPortMeta::default()
    };
    if let SerialPortType::UsbPort(usb) = &info.port_type {
        meta.manufacturer = usb.manufacturer.clone();
        meta.serial_number = usb.serial_number.clone();
        meta.vendor_id = Some(format!("{:04X}", usb.vid));
        meta.product_id = Some(format!("{:04X}", usb.pid));
    }
    meta
}

/// 枚举当前可用串口。
///
/// 跨平台的 `serialport` 只给 USB VID/PID/序列号；Windows 再通过 SetupAPI
/// 补齐 PnP 实例 ID 与位置信息，保证已有连接配置里的 `usbPnpId` 能继续命中。
pub fn list_ports() -> Result<Vec<SerialPortMeta>, String> {
    let ports = serialport::available_ports().map_err(|err| {
        format!(
            "枚举串口失败：{}。请检查串口驱动是否正常。",
            err.description
        )
    })?;
    let mut out: Vec<SerialPortMeta> = ports.iter().map(port_type_meta).collect();

    #[cfg(windows)]
    {
        let windows = windows_port_meta();
        for port in &mut out {
            if let Some(meta) = windows.get(&port.path) {
                if port.manufacturer.is_none() {
                    port.manufacturer = meta.manufacturer.clone();
                }
                if port.serial_number.is_none() {
                    port.serial_number = meta.serial_number.clone();
                }
                port.pnp_id = meta.pnp_id.clone();
                port.location_id = meta.location_id.clone();
            }
        }
    }

    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

pub fn ports_fingerprint(ports: &[SerialPortMeta]) -> String {
    let mut parts: Vec<String> = ports
        .iter()
        .map(|port| {
            format!(
                "{}\u{0}{}\u{0}{}",
                port.path,
                port.serial_number.as_deref().unwrap_or(""),
                port.pnp_id.as_deref().unwrap_or("")
            )
        })
        .collect();
    parts.sort();
    parts.join("\u{1}")
}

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

struct WatcherThread {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for WatcherThread {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// 热插拔监听。Windows 走系统设备通知；其他平台回退 2 秒轮询。
pub struct SerialHotplugWatcher {
    thread: WatcherThread,
    #[cfg(windows)]
    notify: usize,
    #[cfg(windows)]
    context: usize,
}

impl SerialHotplugWatcher {
    pub fn start<F>(mut on_change: F) -> Result<Self, String>
    where
        F: FnMut(Vec<SerialPortMeta>) + Send + 'static,
    {
        let initial = list_ports().unwrap_or_default();
        let mut last_fingerprint = ports_fingerprint(&initial);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        /*
         * Windows 线程池会并发调用 CM 通知回调。Sender 是 !Sync，直接把它
         * 塞进回调上下文属于数据竞争 UB；SyncSender 可以安全地跨线程共享。
         * 容量取 1：去抖线程只关心「有没有事件」，积压的重复通知没有意义。
         */
        let (tx, rx) = mpsc::sync_channel::<()>(1);

        #[cfg(windows)]
        {
            let sender = Box::into_raw(Box::new(tx));
            let mut filter = windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_NOTIFY_FILTER::default();
            filter.cbSize = std::mem::size_of_val(&filter) as u32;
            filter.FilterType =
                windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_NOTIFY_FILTER_TYPE_DEVICEINTERFACE;
            filter.u.DeviceInterface.ClassGuid =
                windows_sys::Win32::System::Ioctl::GUID_DEVINTERFACE_COMPORT;
            let mut notify: windows_sys::Win32::Devices::DeviceAndDriverInstallation::HCMNOTIFICATION =
                std::ptr::null_mut();
            let result = unsafe {
                windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_Register_Notification(
                    &filter,
                    sender as *const core::ffi::c_void,
                    Some(hotplug_callback),
                    &mut notify,
                )
            };
            if result != 0 {
                unsafe {
                    drop(Box::from_raw(sender));
                }
                return Err(format!("注册 Windows 串口热插拔通知失败（CONFIGRET={result}）"));
            }

            let handle = thread::Builder::new()
                .name("portix-serial-hotplug".to_string())
                .spawn(move || {
                    while !stop_thread.load(Ordering::Relaxed) {
                        match rx.recv_timeout(Duration::from_millis(100)) {
                            Ok(()) => {
                                let deadline = Instant::now() + HOTPLUG_DEBOUNCE;
                                while Instant::now() < deadline {
                                    let wait = deadline.saturating_duration_since(Instant::now());
                                    let _ = rx.recv_timeout(wait);
                                }
                                if stop_thread.load(Ordering::Relaxed) {
                                    break;
                                }
                                let next = list_ports().unwrap_or_default();
                                let fingerprint = ports_fingerprint(&next);
                                if fingerprint != last_fingerprint {
                                    last_fingerprint = fingerprint;
                                    on_change(next);
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                });

            let handle = match handle {
                Ok(handle) => handle,
                Err(err) => {
                    /*
                     * 早退路径必须自己收尾：通知已经注册、上下文也已经装箱，
                     * 不注销会让驱动继续往一个已释放的地址回调。
                     */
                    unsafe {
                        windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_Unregister_Notification(
                            notify,
                        );
                        drop(Box::from_raw(sender));
                    }
                    return Err(format!("创建串口热插拔线程失败：{err}"));
                }
            };

            Ok(Self {
                thread: WatcherThread {
                    stop,
                    handle: Some(handle),
                },
                notify: notify as usize,
                context: sender as usize,
            })
        }

        #[cfg(not(windows))]
        {
            drop(tx);
            let handle = thread::Builder::new()
                .name("portix-serial-poll".to_string())
                .spawn(move || {
                    let mut last_check = Instant::now();
                    while !stop_thread.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(100));
                        if last_check.elapsed() < POLL_INTERVAL {
                            continue;
                        }
                        last_check = Instant::now();
                        let next = list_ports().unwrap_or_default();
                        let fingerprint = ports_fingerprint(&next);
                        if fingerprint != last_fingerprint {
                            last_fingerprint = fingerprint;
                            on_change(next);
                        }
                    }
                })
                .map_err(|err| format!("创建串口轮询线程失败：{err}"))?;
            Ok(Self {
                thread: WatcherThread {
                    stop,
                    handle: Some(handle),
                },
            })
        }
    }

    pub fn stop(&mut self) {
        #[cfg(windows)]
        {
            if self.notify != 0 {
                unsafe {
                    windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_Unregister_Notification(
                        self.notify as *mut core::ffi::c_void,
                    );
                }
                self.notify = 0;
            }
            if self.context != 0 {
                unsafe {
                    drop(Box::from_raw(self.context as *mut mpsc::SyncSender<()>));
                }
                self.context = 0;
            }
        }
        self.thread.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.thread.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for SerialHotplugWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(windows)]
unsafe extern "system" fn hotplug_callback(
    _notify: windows_sys::Win32::Devices::DeviceAndDriverInstallation::HCMNOTIFICATION,
    context: *const core::ffi::c_void,
    action: windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_NOTIFY_ACTION,
    _event: *const windows_sys::Win32::Devices::DeviceAndDriverInstallation::CM_NOTIFY_EVENT_DATA,
    _event_size: u32,
) -> u32 {
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL, CM_NOTIFY_ACTION_DEVICEINTERFACEREMOVAL,
    };
    if context.is_null() {
        return 0;
    }
    if action == CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL
        || action == CM_NOTIFY_ACTION_DEVICEINTERFACEREMOVAL
    {
        let sender = &*(context as *const mpsc::SyncSender<()>);
        /* 回调运行在系统线程池里，绝不能阻塞等待消费者。 */
        let _ = sender.try_send(());
    }
    0
}

#[cfg(windows)]
fn windows_port_meta() -> std::collections::HashMap<String, SerialPortMeta> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
        DIGCF_PRESENT, GUID_DEVCLASS_PORTS, SPDRP_FRIENDLYNAME, SPDRP_LOCATION_INFORMATION,
        SPDRP_MFG, SP_DEVINFO_DATA,
    };

    let mut out = std::collections::HashMap::new();
    let set = unsafe {
        SetupDiGetClassDevsW(
            &GUID_DEVCLASS_PORTS,
            null(),
            null_mut(),
            DIGCF_PRESENT,
        )
    };
    if set == -1isize {
        return out;
    }

    let mut index = 0u32;
    loop {
        let mut info = SP_DEVINFO_DATA {
            cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        let ok = unsafe { SetupDiEnumDeviceInfo(set, index, &mut info) };
        if ok == 0 {
            break;
        }
        index += 1;

        let friendly = registry_string(set, &info, SPDRP_FRIENDLYNAME);
        let Some(path) = friendly.as_deref().and_then(extract_com_port) else {
            continue;
        };
        out.insert(
            path,
            SerialPortMeta {
                path: String::new(),
                manufacturer: registry_string(set, &info, SPDRP_MFG),
                serial_number: instance_id(set, &info)
                    .as_deref()
                    .and_then(usb_serial_from_instance),
                pnp_id: instance_id(set, &info),
                location_id: registry_string(set, &info, SPDRP_LOCATION_INFORMATION),
                product_id: None,
                vendor_id: None,
            },
        );
    }
    unsafe {
        SetupDiDestroyDeviceInfoList(set);
    }
    out
}

#[cfg(windows)]
fn extract_com_port(name: &str) -> Option<String> {
    let start = name.rfind("(COM")?;
    let rest = &name[start + 1..];
    let end = rest.find(')')?;
    Some(rest[..end].to_string())
}

#[cfg(windows)]
fn usb_serial_from_instance(instance: &str) -> Option<String> {
    let upper = instance.to_ascii_uppercase();
    if !upper.starts_with("USB\\") {
        return None;
    }
    instance.rsplit('\\').next().map(str::to_string)
}

#[cfg(windows)]
fn registry_string(
    set: windows_sys::Win32::Devices::DeviceAndDriverInstallation::HDEVINFO,
    info: &windows_sys::Win32::Devices::DeviceAndDriverInstallation::SP_DEVINFO_DATA,
    property: u32,
) -> Option<String> {
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::SetupDiGetDeviceRegistryPropertyW;
    let mut buf = [0u8; 2048];
    let mut kind = 0u32;
    let mut needed = 0u32;
    let ok = unsafe {
        SetupDiGetDeviceRegistryPropertyW(
            set,
            info,
            property,
            &mut kind,
            buf.as_mut_ptr(),
            buf.len() as u32,
            &mut needed,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(utf16_lossy(&buf, needed as usize))
}

#[cfg(windows)]
fn instance_id(
    set: windows_sys::Win32::Devices::DeviceAndDriverInstallation::HDEVINFO,
    info: &windows_sys::Win32::Devices::DeviceAndDriverInstallation::SP_DEVINFO_DATA,
) -> Option<String> {
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::SetupDiGetDeviceInstanceIdW;
    let mut buf = [0u16; 1024];
    let mut needed = 0u32;
    let ok = unsafe {
        SetupDiGetDeviceInstanceIdW(
            set,
            info,
            buf.as_mut_ptr(),
            buf.len() as u32,
            &mut needed,
        )
    };
    if ok == 0 || needed == 0 {
        return None;
    }
    let len = (needed as usize).min(buf.len());
    let units: Vec<u16> = buf[..len]
        .iter()
        .copied()
        .take_while(|unit| *unit != 0)
        .collect();
    Some(String::from_utf16_lossy(&units))
}

#[cfg(windows)]
fn utf16_lossy(buf: &[u8], needed: usize) -> String {
    let len = needed.min(buf.len());
    let (pairs, _) = buf[..len].as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    String::from_utf16_lossy(&units)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(path: &str, serial: Option<&str>, pnp: Option<&str>) -> SerialPortMeta {
        SerialPortMeta {
            path: path.to_string(),
            serial_number: serial.map(str::to_string),
            pnp_id: pnp.map(str::to_string),
            ..SerialPortMeta::default()
        }
    }

    #[test]
    fn fingerprint_ignores_order_but_detects_device_swap() {
        let a = meta("COM3", Some("SN-A"), Some("PNP-A"));
        let b = meta("COM4", Some("SN-B"), Some("PNP-B"));
        assert_eq!(
            ports_fingerprint(&[a.clone(), b.clone()]),
            ports_fingerprint(&[b, a.clone()])
        );
        let replaced = meta("COM3", Some("SN-OTHER"), Some("PNP-A"));
        assert_ne!(
            ports_fingerprint(&[a]),
            ports_fingerprint(&[replaced])
        );
    }

    #[test]
    fn rejects_unknown_serial_parameters() {
        assert!(data_bits(4).is_err());
        assert!(stop_bits(1.5).is_err());
        assert!(parity("mark").is_err());
        assert!(flow_control("rts").is_err());
    }

    #[test]
    fn empty_path_is_rejected_before_touching_driver() {
        let err = NativeSerialPort::open(
            SerialConfig {
                path: "  ".to_string(),
                baud_rate: 115200,
                data_bits: 8,
                stop_bits: 1.0,
                parity: "none".to_string(),
                flow_control: "none".to_string(),
            },
            |_| {},
        )
        .err()
        .expect("empty path must fail");
        assert!(err.contains("未选择串口"));
    }
}
