use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{
    ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi_derive::napi;

#[napi(object)]
pub struct NativeLocalShell {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub path: String,
    pub args: Vec<String>,
}

impl From<portix_core::pty::LocalShellInfo> for NativeLocalShell {
    fn from(info: portix_core::pty::LocalShellInfo) -> Self {
        Self {
            id: info.id,
            kind: info.kind,
            label: info.label,
            path: info.path,
            args: info.args,
        }
    }
}

#[napi(object)]
pub struct NativePtyOptions {
    pub program: String,
    pub args: Option<Vec<String>>,
    pub cwd: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[napi]
pub fn list_local_shells() -> Vec<NativeLocalShell> {
    portix_core::pty::list_shells()
        .into_iter()
        .map(NativeLocalShell::from)
        .collect()
}

#[napi]
pub struct NativePty {
    inner: Mutex<Option<portix_core::pty::PtySession>>,
}

impl Drop for NativePty {
    fn drop(&mut self) {
        self.close();
    }
}

#[napi]
impl NativePty {
    #[napi(factory)]
    pub fn open(
        options: NativePtyOptions,
        on_data: napi::JsFunction,
        on_exit: Option<napi::JsFunction>,
    ) -> Result<Self> {
        let data_tsfn: ThreadsafeFunction<Buffer, ErrorStrategy::Fatal> =
            on_data.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;
        let exit_tsfn: Option<ThreadsafeFunction<Option<u32>, ErrorStrategy::Fatal>> =
            match on_exit {
                Some(func) => Some(func.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?),
                None => None,
            };

        let args = options.args.unwrap_or_default();
        let cols = options.cols.unwrap_or(80);
        let rows = options.rows.unwrap_or(24);

        let session = portix_core::pty::PtySession::spawn(
            &options.program,
            &args,
            options.cwd.as_deref(),
            cols,
            rows,
            move |bytes| {
                let _ = data_tsfn.call(bytes.into(), ThreadsafeFunctionCallMode::NonBlocking);
            },
            move |exit_code| {
                if let Some(tsfn) = exit_tsfn {
                    let _ = tsfn.call(exit_code, ThreadsafeFunctionCallMode::NonBlocking);
                }
            },
        )
        .map_err(Error::from_reason)?;

        Ok(Self {
            inner: Mutex::new(Some(session)),
        })
    }

    #[napi]
    pub fn write(&self, data: Buffer) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("PTY 句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("PTY 会话已关闭"))?
            .write(data.as_ref())
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("PTY 句柄已失效"))?;
        guard
            .as_ref()
            .ok_or_else(|| Error::from_reason("PTY 会话已关闭"))?
            .resize(cols, rows)
            .map_err(Error::from_reason)
    }

    #[napi]
    pub fn close(&self) {
        let session = self.inner.lock().ok().and_then(|mut guard| guard.take());
        if let Some(session) = session {
            session.close();
        }
    }
}
