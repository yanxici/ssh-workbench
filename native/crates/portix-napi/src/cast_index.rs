use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::Task;
use napi_derive::napi;

#[napi(object)]
pub struct NativeCastMeta {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub title: Option<String>,
    #[napi(js_name = "timestamp")]
    pub timestamp: Option<f64>,
    pub events: u32,
    pub duration: f64,
    pub bytes: f64,
    #[napi(js_name = "badLines")]
    pub bad_lines: u32,
}

#[napi(object)]
pub struct NativeCastEvent {
    pub index: u32,
    pub t: f64,
    pub kind: String,
    pub data: String,
}

#[napi(object)]
pub struct NativeCastChunk {
    pub events: Vec<NativeCastEvent>,
    #[napi(js_name = "nextIndex")]
    pub next_index: u32,
    pub total: u32,
    pub done: bool,
}

fn map_cast_chunk(chunk: portix_core::cast_index::CastChunk) -> NativeCastChunk {
    NativeCastChunk {
        events: chunk
            .events
            .into_iter()
            .map(|event| NativeCastEvent {
                index: event.index,
                t: event.t,
                kind: event.kind,
                data: event.data,
            })
            .collect(),
        next_index: chunk.next_index,
        total: chunk.total,
        done: chunk.done,
    }
}

pub struct OpenCastTask {
    path: String,
}

impl Task for OpenCastTask {
    type Output = portix_core::cast_index::CastIndex;
    type JsValue = CastIndexHandle;

    fn compute(&mut self) -> Result<Self::Output> {
        portix_core::cast_index::CastIndex::open(&self.path).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(CastIndexHandle {
            inner: Arc::new(Mutex::new(Some(Arc::new(output)))),
        })
    }
}

pub struct ReadCastTask {
    index: Arc<portix_core::cast_index::CastIndex>,
    from: f64,
    start: u32,
    limit: u32,
    by_time: bool,
}

impl Task for ReadCastTask {
    type Output = portix_core::cast_index::CastChunk;
    type JsValue = NativeCastChunk;

    fn compute(&mut self) -> Result<Self::Output> {
        let result = if self.by_time {
            self.index.read_window(self.from, self.limit)
        } else {
            self.index.read_range(self.start, self.limit)
        };
        result.map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(map_cast_chunk(output))
    }
}

#[napi]
pub struct CastIndexHandle {
    inner: Arc<Mutex<Option<Arc<portix_core::cast_index::CastIndex>>>>,
}

impl CastIndexHandle {
    fn index(&self) -> Result<Arc<portix_core::cast_index::CastIndex>> {
        self.inner
            .lock()
            .map_err(|_| Error::from_reason("日志索引状态已失效"))?
            .clone()
            .ok_or_else(|| Error::from_reason("日志索引已关闭"))
    }
}

#[napi]
impl CastIndexHandle {
    #[napi]
    pub fn meta(&self) -> Result<NativeCastMeta> {
        let meta = self.index()?.meta();
        Ok(NativeCastMeta {
            version: meta.header.version,
            width: meta.header.width,
            height: meta.header.height,
            title: meta.header.title,
            timestamp: meta.header.timestamp.map(|value| value as f64),
            events: meta.events,
            duration: meta.duration,
            bytes: meta.bytes as f64,
            bad_lines: meta.bad_lines,
        })
    }

    /// 按事件序号拉一页。文件读取与 JSON 解析都在 libuv 线程池执行，
    /// 不阻塞 Electron 主进程事件循环。
    #[napi]
    pub fn read_range(&self, start: u32, count: u32) -> Result<AsyncTask<ReadCastTask>> {
        Ok(AsyncTask::new(ReadCastTask {
            index: self.index()?,
            from: 0.0,
            start,
            limit: count.min(portix_core::cast_index::MAX_PAGE_EVENTS),
            by_time: false,
        }))
    }

    /// 按时间窗拉一页。倍速切换 / 从头重播时不必重新扫描整份文件。
    #[napi]
    pub fn read_window(&self, from: f64, limit: u32) -> Result<AsyncTask<ReadCastTask>> {
        Ok(AsyncTask::new(ReadCastTask {
            index: self.index()?,
            from,
            start: 0,
            limit: limit.min(portix_core::cast_index::MAX_PAGE_EVENTS),
            by_time: true,
        }))
    }

    /// 显式释放；已在后台执行的分页持有 Arc，可安全跑完。
    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = None;
        }
    }
}

#[napi(js_name = "openCastIndex")]
pub fn open_cast_index(path: String) -> AsyncTask<OpenCastTask> {
    AsyncTask::new(OpenCastTask { path })
}
