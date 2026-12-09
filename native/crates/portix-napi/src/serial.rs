use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{
    ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi::Task;
use napi_derive::napi;

#[napi(object)]
pub struct NativeSerialPortMeta {
    pub path: String,
    pub manufacturer: Option<String>,
    #[napi(js_name = "serialNumber")]
    pub serial_number: Option<String>,
    #[napi(js_name = "pnpId")]
    pub pnp_id: Option<String>,
    #[napi(js_name = "locationId")]
    pub location_id: Option<String>,
    #[napi(js_name = "productId")]
    pub product_id: Option<String>,
    #[napi(js_name = "vendorId")]
    pub vendor_id: Option<String>,
}

impl From<portix_core::serial::SerialPortMeta> for NativeSerialPortMeta {
    fn from(meta: portix_core::serial::SerialPortMeta) -> Self {
        Self {
            path: meta.path,
            manufacturer: meta.manufacturer,
            serial_number: meta.serial_number,
            pnp_id: meta.pnp_id,
            location_id: meta.location_id,
            product_id: meta.product_id,
            vendor_id: meta.vendor_id,
        }
    }
}

#[napi(object)]
pub struct NativeSerialConfig {
    pub path: String,
    #[napi(js_name = "baudRate")]
    pub baud_rate: u32,
    #[napi(js_name = "dataBits")]
    pub data_bits: u32,
    #[napi(js_name = "stopBits")]
    pub stop_bits: f64,
    pub parity: String,
    #[napi(js_name = "flowControl")]
    pub flow_control: String,
}

#[napi(object)]
pub struct NativeSerialEvent {
    pub kind: String,
    pub data: Option<Buffer>,
    pub error: Option<String>,
}

pub struct SerialListPortsTask;

impl Task for SerialListPortsTask {
    type Output = Vec<portix_core::serial::SerialPortMeta>;
    type JsValue = Vec<NativeSerialPortMeta>;

    fn compute(&mut self) -> Result<Self::Output> {
        portix_core::serial::list_ports().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into_iter().map(NativeSerialPortMeta::from).collect())
    }
}

/// 端口枚举放到后台线程，避免 SetupAPI 枚举卡住 Electron 主进程。
#[napi]
pub fn serial_list_ports() -> AsyncTask<SerialListPortsTask> {
    AsyncTask::new(SerialListPortsTask)
}

pub struct SerialOpenTask {
    config: NativeSerialConfig,
    callback: ThreadsafeFunction<NativeSerialEvent, ErrorStrategy::Fatal>,
}

impl Task for SerialOpenTask {
    type Output = portix_core::serial::NativeSerialPort;
    type JsValue = NativeSerialPort;

    fn compute(&mut self) -> Result<Self::Output> {
        let config = portix_core::serial::SerialConfig {
            path: self.config.path.clone(),
            baud_rate: self.config.baud_rate,
            data_bits: self.config.data_bits as u8,
            stop_bits: self.config.stop_bits,
            parity: self.config.parity.clone(),
            flow_control: self.config.flow_control.clone(),
        };
        let callback = self.callback.clone();
        portix_core::serial::NativeSerialPort::open(config, move |event| {
            let payload = match event {
                portix_core::serial::SerialEvent::Data(bytes) => NativeSerialEvent {
                    kind: "data".to_string(),
                    data: Some(bytes.into()),
                    error: None,
                },
                portix_core::serial::SerialEvent::Error(message) => NativeSerialEvent {
                    kind: "error".to_string(),
                    data: None,
                    error: Some(message),
                },
                portix_core::serial::SerialEvent::Closed => NativeSerialEvent {
                    kind: "closed".to_string(),
                    data: None,
                    error: None,
                },
            };
            let _ = callback.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
        })
        .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(NativeSerialPort {
            inner: Mutex::new(Some(output)),
        })
    }
}

#[napi]
pub struct NativeSerialPort {
    inner: Mutex<Option<portix_core::serial::NativeSerialPort>>,
}

impl Drop for NativeSerialPort {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut port) = guard.take() {
                port.close();
            }
        }
    }
}

#[napi]
impl NativeSerialPort {
    #[napi]
    pub fn write(&self, bytes: Buffer) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("串口句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("串口已关闭"))?
            .write(bytes.as_ref())
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn set_signals(&self, dtr: Option<bool>, rts: Option<bool>) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("串口句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("串口已关闭"))?
            .set_signals(dtr, rts)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn set_break(&self, active: bool) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("串口句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("串口已关闭"))?
            .set_break(active)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn set_baud_rate(&self, baud_rate: u32) -> Result<u32> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("串口句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("串口已关闭"))?
            .set_baud_rate(baud_rate)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut port) = guard.take() {
                port.close();
            }
        }
    }
}

#[napi]
pub fn serial_open(
    config: NativeSerialConfig,
    callback: napi::JsFunction,
) -> Result<AsyncTask<SerialOpenTask>> {
    let callback: ThreadsafeFunction<NativeSerialEvent, ErrorStrategy::Fatal> =
        callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;
    Ok(AsyncTask::new(SerialOpenTask { config, callback }))
}

#[napi]
pub struct NativeSerialWatcher {
    inner: Mutex<Option<portix_core::serial::SerialHotplugWatcher>>,
}

impl Default for NativeSerialWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for NativeSerialWatcher {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut watcher) = guard.take() {
                watcher.stop();
            }
        }
    }
}

#[napi]
impl NativeSerialWatcher {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    #[napi]
    pub fn start(&self, env: Env, callback: napi::JsFunction) -> Result<()> {
        let mut callback: ThreadsafeFunction<Vec<NativeSerialPortMeta>, ErrorStrategy::Fatal> =
            callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;
        /*
         * 监听器是可选的后台能力：它不应该单独把 Node 事件循环撑住。
         * 调用方忘记 stop()（异常退出路径）时，进程仍要能正常退出。
         */
        callback.unref(&env)?;
        let watcher = portix_core::serial::SerialHotplugWatcher::start(move |ports| {
            let payload: Vec<NativeSerialPortMeta> =
                ports.into_iter().map(NativeSerialPortMeta::from).collect();
            let _ = callback.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
        })
        .map_err(Error::from_reason)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("串口监听句柄已失效"))?;
        if let Some(mut old) = guard.replace(watcher) {
            old.stop();
        }
        Ok(())
    }

    #[napi]
    pub fn stop(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut watcher) = guard.take() {
                watcher.stop();
            }
        }
    }
}
