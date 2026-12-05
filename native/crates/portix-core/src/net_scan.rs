use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::net::TcpStream;
use tokio::sync::Semaphore;

#[derive(Clone)]
pub struct ScanHost {
    pub ip: String,
    pub open_ports: Vec<u16>,
    pub latency_ms: Option<u64>,
}

pub struct ScanState {
    pub scanned: u32,
    pub total: u32,
    pub found: Vec<ScanHost>,
    pub done: bool,
}

/// 并发 TCP 探测。取消信号在每个连接前检查，不等待超时的 socket 收尾。
pub async fn scan(
    hosts: Vec<String>,
    ports: Vec<u16>,
    timeout_ms: u64,
    concurrency: usize,
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<ScanState>>,
) {
    let total = hosts.len() as u32;
    {
        let mut guard = state.lock().unwrap_or_else(|err| err.into_inner());
        guard.total = total;
    }
    let semaphore = Arc::new(Semaphore::new(concurrency.max(1)));
    let mut tasks = Vec::with_capacity(hosts.len());

    for ip in hosts {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let permit = match semaphore.clone().acquire_owned().await {
            Ok(permit) => permit,
            Err(_) => break,
        };
        let ports = ports.clone();
        let cancel = cancel.clone();
        let state = state.clone();
        tasks.push(tokio::spawn(async move {
            let _permit = permit;
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let host = probe_host(&ip, &ports, timeout_ms, &cancel).await;
            let mut guard = state.lock().unwrap_or_else(|err| err.into_inner());
            guard.scanned += 1;
            if let Some(host) = host {
                guard.found.push(host);
            }
        }));
    }

    for task in tasks {
        let _ = task.await;
    }
    let mut guard = state.lock().unwrap_or_else(|err| err.into_inner());
    guard.done = true;
}

async fn probe_host(ip: &str, ports: &[u16], timeout_ms: u64, cancel: &AtomicBool) -> Option<ScanHost> {
    let mut open_ports = Vec::new();
    let mut latency_ms = None;
    for port in ports {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        let Ok(ip_addr) = ip.parse::<IpAddr>() else {
            continue;
        };
        let addr = SocketAddr::new(ip_addr, *port);
        let started = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            TcpStream::connect(addr),
        )
        .await;
        if matches!(result, Ok(Ok(_))) {
            open_ports.push(*port);
            if latency_ms.is_none() {
                latency_ms = Some(started.elapsed().as_millis() as u64);
            }
        }
    }
    if open_ports.is_empty() {
        None
    } else {
        Some(ScanHost {
            ip: ip.to_string(),
            open_ports,
            latency_ms,
        })
    }
}

