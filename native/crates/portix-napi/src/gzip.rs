use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::Task;
use napi_derive::napi;

#[napi]
pub struct GzipDecoderHandle {
    /*
     * 解压必须跑在 libuv 线程池里。车床状态用 Arc 共享给 AsyncTask，
     * Mutex 同时负责两件事：让同一句柄上的 write/finish 串行，以及让
     * close() 与正在执行的解压安全互斥。
     */
    inner: Arc<Mutex<Option<portix_core::gzip_stream::GzipStreamDecoder>>>,
}

enum GzipTaskOp {
    Write(Vec<u8>),
    Finish,
}

pub struct GzipDecoderTask {
    inner: Arc<Mutex<Option<portix_core::gzip_stream::GzipStreamDecoder>>>,
    op: GzipTaskOp,
}

impl Task for GzipDecoderTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("gzip 解码器状态已失效"))?;
        let decoder = guard
            .as_mut()
            .ok_or_else(|| Error::from_reason("gzip 解码器已关闭"))?;
        match &self.op {
            GzipTaskOp::Write(chunk) => decoder.write(chunk).map_err(Error::from_reason),
            GzipTaskOp::Finish => decoder.finish().map_err(Error::from_reason),
        }
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
impl GzipDecoderHandle {
    #[napi(constructor)]
    pub fn new(max_output_bytes: u32) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Some(
                portix_core::gzip_stream::GzipStreamDecoder::new(max_output_bytes as usize),
            ))),
        }
    }

    #[napi]
    pub fn write(&self, chunk: Buffer) -> Result<AsyncTask<GzipDecoderTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(GzipDecoderTask {
            inner: Arc::clone(&self.inner),
            op: GzipTaskOp::Write(chunk.to_vec()),
        }))
    }

    #[napi]
    pub fn finish(&self) -> Result<AsyncTask<GzipDecoderTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(GzipDecoderTask {
            inner: Arc::clone(&self.inner),
            op: GzipTaskOp::Finish,
        }))
    }

    /// 显式释放 Rust 堆上的解码状态；不再依赖 V8 GC 的回收时机。
    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = None;
        }
    }
}

impl GzipDecoderHandle {
    fn ensure_open(&self) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("gzip 解码器状态已失效"))?;
        if guard.is_none() {
            return Err(Error::from_reason("gzip 解码器已关闭"));
        }
        Ok(())
    }
}
