use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use napi_derive::napi;

#[napi(object)]
pub struct NativeScanHost {
    pub ip: String,
    #[napi(js_name = "openPorts")]
    pub open_ports: Vec<u16>,
    #[napi(js_name = "latencyMs")]
    pub latency_ms: Option<f64>,
}

#[napi(object)]
pub struct NativeScanProgress {
    pub scanned: u32,
    pub total: u32,
    pub found: Vec<NativeScanHost>,
    pub done: bool,
}

struct ScanHandle {
    state: Arc<Mutex<portix_core::net_scan::ScanState>>,
    cancel: Arc<AtomicBool>,
}

#[napi]
pub struct NetScanTask {
    handle: Mutex<Option<ScanHandle>>,
}

impl Default for NetScanTask {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for NetScanTask {
    fn drop(&mut self) {
        // 对象被 GC 时取消后台扫描，避免孤儿线程继续扫网段。
        self.cancel();
    }
}

#[napi]
impl NetScanTask {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            handle: Mutex::new(None),
        }
    }

    #[napi]
    pub fn start(&self, hosts: Vec<String>, ports: Vec<u32>, timeout_ms: u32, concurrency: u32) {
        self.cancel();
        let state = Arc::new(Mutex::new(portix_core::net_scan::ScanState {
            scanned: 0,
            total: hosts.len() as u32,
            found: Vec::new(),
            done: false,
        }));
        let cancel = Arc::new(AtomicBool::new(false));
        {
            // 锁中毒只可能来自别的扫描线程持锁时 panic；此时把内层取回继续用，
            // 让本轮 start 正常接管，而不是 abort 整个主进程。
            let mut guard = self.handle.lock().unwrap_or_else(|err| err.into_inner());
            *guard = Some(ScanHandle {
                state: state.clone(),
                cancel: cancel.clone(),
            });
        }
        // 端口原样 `as u16` 会把 65536 悄悄变成 0（也就是「扫 0 号端口」），
        // 越界值直接丢弃比扫错端口更安全；正常调用点已在 IPC 层校验过范围。
        let ports: Vec<u16> = ports
            .into_iter()
            .filter_map(|port| u16::try_from(port).ok())
            .collect();
        std::thread::spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(_) => {
                    state.lock().unwrap_or_else(|err| err.into_inner()).done = true;
                    return;
                }
            };
            runtime.block_on(portix_core::net_scan::scan(
                hosts,
                ports,
                timeout_ms as u64,
                concurrency as usize,
                cancel,
                state,
            ));
        });
    }

    #[napi]
    pub fn progress(&self) -> NativeScanProgress {
        let guard = self.handle.lock().unwrap_or_else(|err| err.into_inner());
        let Some(handle) = guard.as_ref() else {
            return NativeScanProgress {
                scanned: 0,
                total: 0,
                found: Vec::new(),
                done: true,
            };
        };
        let state = handle.state.lock().unwrap_or_else(|err| err.into_inner());
        let mut found: Vec<NativeScanHost> = state
            .found
            .iter()
            .map(|host| NativeScanHost {
                ip: host.ip.clone(),
                open_ports: host.open_ports.clone(),
                latency_ms: host.latency_ms.map(|value| value as f64),
            })
            .collect();
        found.sort_by(|a, b| a.ip.cmp(&b.ip));
        NativeScanProgress {
            scanned: state.scanned,
            total: state.total,
            found,
            done: state.done,
        }
    }

    #[napi]
    pub fn cancel(&self) {
        // Drop 里也会调到这里：panic 展开期间二次 panic 会直接 abort，
        // 所以是「取不回就跳过」而不是 unwrap。
        if let Ok(guard) = self.handle.lock() {
            if let Some(handle) = guard.as_ref() {
                handle.cancel.store(true, Ordering::Relaxed);
            }
        }
    }
}
