use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::types::{list_ports, ports_fingerprint, SerialPortMeta};

#[cfg(not(windows))]
const POLL_INTERVAL: Duration = Duration::from_secs(2);
#[cfg(windows)]
const HOTPLUG_DEBOUNCE: Duration = Duration::from_millis(200);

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

        #[cfg(windows)]
        {
            /*
             * Windows 线程池会并发调用 CM 通知回调。Sender 是 !Sync，直接把它
             * 塞进回调上下文属于数据竞争 UB；SyncSender 可以安全地跨线程共享。
             * 容量取 1：去抖线程只关心「有没有事件」，积压的重复通知没有意义。
             */
            let (tx, rx) = mpsc::sync_channel::<()>(1);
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
