use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct NativeZmodemFileInfo {
    pub name: String,
    pub size: Option<u32>,
    pub mtime: Option<u32>,
    pub mode: Option<u32>,
}

#[napi(object)]
pub struct NativeZmodemEvent {
    /// offer / file_completed / session_completed / aborted / error
    pub kind: String,
    pub file: Option<NativeZmodemFileInfo>,
    pub message: Option<String>,
}

#[napi(object)]
pub struct NativeZmodemFileChunk {
    pub offset: u32,
    pub data: Buffer,
}

#[napi(object)]
pub struct NativeZmodemReadRequest {
    pub offset: u32,
    #[napi(js_name = "maxLen")]
    pub max_len: u32,
}

#[napi(object)]
pub struct NativeZmodemPumpResult {
    pub passthrough: Buffer,
    #[napi(js_name = "toServer")]
    pub to_server: Buffer,
    #[napi(js_name = "fileWrites")]
    pub file_writes: Vec<NativeZmodemFileChunk>,
    pub events: Vec<NativeZmodemEvent>,
    #[napi(js_name = "readRequest")]
    pub read_request: Option<NativeZmodemReadRequest>,
    pub direction: Option<String>,
    pub active: bool,
    pub done: bool,
    pub error: Option<String>,
}

fn map_zmodem_file(info: portix_core::zmodem::ZmodemFileInfo) -> NativeZmodemFileInfo {
    NativeZmodemFileInfo {
        name: info.name,
        size: info.size,
        mtime: info.modified,
        mode: info.mode,
    }
}

impl From<portix_core::zmodem::ZmodemFeedResult> for NativeZmodemPumpResult {
    fn from(result: portix_core::zmodem::ZmodemFeedResult) -> Self {
        let active = result.direction.is_some() && !result.done;
        NativeZmodemPumpResult {
            passthrough: result.passthrough.into(),
            to_server: result.to_server.into(),
            file_writes: result
                .file_writes
                .into_iter()
                .map(|chunk| NativeZmodemFileChunk {
                    offset: chunk.offset,
                    data: chunk.data.into(),
                })
                .collect(),
            events: result
                .events
                .into_iter()
                .map(|event| match event {
                    portix_core::zmodem::ZmodemEvent::Offer(info) => NativeZmodemEvent {
                        kind: "offer".to_string(),
                        file: Some(map_zmodem_file(info)),
                        message: None,
                    },
                    portix_core::zmodem::ZmodemEvent::FileCompleted => NativeZmodemEvent {
                        kind: "file_completed".to_string(),
                        file: None,
                        message: None,
                    },
                    portix_core::zmodem::ZmodemEvent::SessionCompleted => NativeZmodemEvent {
                        kind: "session_completed".to_string(),
                        file: None,
                        message: None,
                    },
                    portix_core::zmodem::ZmodemEvent::Aborted => NativeZmodemEvent {
                        kind: "aborted".to_string(),
                        file: None,
                        message: None,
                    },
                    portix_core::zmodem::ZmodemEvent::Error(message) => NativeZmodemEvent {
                        kind: "error".to_string(),
                        file: None,
                        message: Some(message),
                    },
                })
                .collect(),
            read_request: result.read_request.map(|request| NativeZmodemReadRequest {
                offset: request.offset,
                max_len: request.max_len as u32,
            }),
            direction: result.direction.map(|role| role.as_str().to_string()),
            active,
            done: result.done,
            error: result.error,
        }
    }
}

#[napi]
pub struct NativeZmodemSession {
    inner: Mutex<Option<portix_core::zmodem::ZmodemSession>>,
}

impl Default for NativeZmodemSession {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for NativeZmodemSession {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut session) = guard.take() {
                session.close();
            }
        }
    }
}

impl NativeZmodemSession {
    fn with_session<T>(
        &self,
        run: impl FnOnce(
            &mut portix_core::zmodem::ZmodemSession,
        ) -> std::result::Result<T, String>,
    ) -> Result<T> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("ZMODEM 句柄已失效"))?;
        let session = guard
            .as_mut()
            .ok_or_else(|| Error::from_reason("ZMODEM 会话已关闭"))?;
        run(session).map_err(Error::from_reason)
    }
}

#[napi]
impl NativeZmodemSession {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Some(portix_core::zmodem::ZmodemSession::new(true))),
        }
    }

    #[napi]
    pub fn feed(&self, bytes: Buffer) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| Ok(session.feed(bytes.as_ref()).into()))
    }

    #[napi]
    pub fn flush_pending(&self) -> Result<Buffer> {
        self.with_session(|session| Ok(session.flush_pending().into()))
    }

    #[napi(js_name = "acceptReceive")]
    pub fn accept_receive(&self, offset: u32) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| session.accept_receive(offset).map(Into::into))
    }

    #[napi(js_name = "skipReceive")]
    pub fn skip_receive(&self) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| session.skip_receive().map(Into::into))
    }

    #[napi(js_name = "startSend")]
    pub fn start_send(&self, files: Vec<NativeZmodemFileInfo>) -> Result<NativeZmodemPumpResult> {
        let files = files
            .into_iter()
            .map(|file| portix_core::zmodem::ZmodemFileInfo {
                name: file.name,
                size: file.size,
                modified: file.mtime,
                mode: file.mode,
            })
            .collect();
        self.with_session(|session| session.start_send(files).map(Into::into))
    }

    #[napi(js_name = "submitFile")]
    pub fn submit_file(&self, bytes: Buffer) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| session.submit_file(bytes.as_ref()).map(Into::into))
    }

    #[napi(js_name = "fileWritten")]
    pub fn file_written(&self, bytes: u32) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| {
            session
                .file_written(bytes as usize)
                .map(Into::into)
        })
    }

    #[napi]
    pub fn abort(&self) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| Ok(session.abort().into()))
    }

    #[napi]
    pub fn timeout(&self) -> Result<NativeZmodemPumpResult> {
        self.with_session(|session| Ok(session.timeout().into()))
    }

    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut session) = guard.take() {
                session.close();
            }
        }
    }
}
