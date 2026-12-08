#![allow(clippy::needless_return)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{
    ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi::Task;
use napi_derive::napi;

/* ------------------------------ encoding ------------------------------ */

#[napi(object)]
pub struct NativeDetectResult {
    pub content: String,
    pub encoding: String,
}

#[napi(object)]
pub struct NativeStreamEncoding {
    pub encoding: String,
    #[napi(js_name = "bomLen")]
    pub bom_len: u32,
}

#[napi]
pub fn encoding_detect(buf: Buffer) -> NativeDetectResult {
    let decoded = portix_core::encoding::detect(buf.as_ref());
    NativeDetectResult {
        content: decoded.content,
        encoding: decoded.encoding.to_string(),
    }
}

#[napi]
pub fn encoding_encode(content: String, encoding: String) -> Result<Buffer> {
    match portix_core::encoding::encode(&content, &encoding) {
        Ok(bytes) => Ok(bytes.into()),
        Err(err) => Err(Error::from_reason(err)),
    }
}

#[napi]
pub fn encoding_stream_encoding(first: Buffer) -> Result<NativeStreamEncoding> {
    match portix_core::encoding::detect_stream(first.as_ref()) {
        Ok((encoding, bom_len)) => Ok(NativeStreamEncoding {
            encoding: encoding.to_string(),
            bom_len: bom_len as u32,
        }),
        Err(err) => Err(Error::from_reason(err)),
    }
}

/* -------------------------- text range / TFTP ------------------------- */

#[napi(object)]
pub struct NativeGbPendingResult {
    pub pending: Option<u8>,
    pub states: Buffer,
}

fn map_gb_pending(result: Option<u8>, states: [u8; 4]) -> NativeGbPendingResult {
    NativeGbPendingResult {
        pending: result,
        states: Buffer::from(states.to_vec()),
    }
}

#[napi]
pub fn gb_pending_bytes(buf: Buffer, begin: u32) -> NativeGbPendingResult {
    let mut pending = portix_core::text_range::GbPending::new();
    let end = (begin as usize).min(buf.len());
    let result = pending.push_block_backward(&buf[..end]);
    map_gb_pending(result, pending.states())
}

#[napi]
pub fn gb_pending_block(
    states: Buffer,
    block: Buffer,
    _file_start: Option<bool>,
) -> Result<NativeGbPendingResult> {
    if states.len() != 4 {
        return Err(Error::from_reason("GB18030 状态必须包含 4 个字节"));
    }
    let initial = [states[0], states[1], states[2], states[3]];
    let mut pending = portix_core::text_range::GbPending::from_states(initial);
    let result = pending.push_block_backward(block.as_ref());
    Ok(map_gb_pending(result, pending.states()))
}

#[napi(object)]
pub struct NativeTftpOption {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct NativeTftpRrq {
    pub filename: String,
    pub mode: String,
    pub options: Vec<NativeTftpOption>,
}

#[napi]
pub fn tftp_parse_rrq(payload: Buffer) -> Option<NativeTftpRrq> {
    portix_core::tftp::parse_rrq(payload.as_ref()).map(|request| NativeTftpRrq {
        filename: request.filename,
        mode: request.mode,
        options: request
            .options
            .into_iter()
            .map(|(key, value)| NativeTftpOption { key, value })
            .collect(),
    })
}

#[napi]
pub fn tftp_clamp_block_size(raw: Option<String>) -> u16 {
    portix_core::tftp::clamp_block_size(raw.as_deref())
}

#[napi]
pub fn tftp_error_packet(code: u16, message: String) -> Buffer {
    portix_core::tftp::error_packet(code, &message).into()
}

#[napi]
pub fn tftp_data_packet(block: u16, payload: Buffer) -> Buffer {
    portix_core::tftp::data_packet(block, payload.as_ref()).into()
}

#[napi]
pub fn tftp_oack_packet(options: Vec<NativeTftpOption>) -> Buffer {
    let options = options
        .into_iter()
        .map(|option| (option.key, option.value))
        .collect::<Vec<_>>();
    portix_core::tftp::oack_packet(&options).into()
}

/* ----------------------------- gzip stream ---------------------------- */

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

#[napi]
pub struct TextDecoderHandle {
    inner: Mutex<portix_core::encoding::StreamDecoder>,
}

#[napi]
impl TextDecoderHandle {
    #[napi(constructor)]
    pub fn new(encoding: String) -> Result<Self> {
        let inner = portix_core::encoding::StreamDecoder::new(&encoding)
            .map_err(Error::from_reason)?;
        Ok(Self {
            inner: Mutex::new(inner),
        })
    }

    #[napi]
    pub fn write(&self, buf: Buffer) -> String {
        // 锁中毒（持锁线程 panic）时不要 abort 整个主进程：解码器没有
        // 「状态被写坏」的中间态，直接取回内层数据继续用是安全的。
        // release 是 panic="abort"，这个分支只会在 debug / 测试 profile 出现。
        let mut guard = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        guard.write(buf.as_ref())
    }

    #[napi]
    pub fn end(&self) -> String {
        let mut guard = self.inner.lock().unwrap_or_else(|err| err.into_inner());
        guard.end()
    }
}

/* -------------------------------- diff -------------------------------- */

#[napi(object)]
pub struct NativeDiffLine {
    #[napi(js_name = "type")]
    pub kind: String,
    pub text: String,
}

#[napi]
pub fn line_diff(old_text: String, new_text: String) -> Vec<NativeDiffLine> {
    portix_core::diff::line_diff(&old_text, &new_text)
        .into_iter()
        .map(|line| NativeDiffLine {
            kind: line.kind.to_string(),
            text: line.text,
        })
        .collect()
}

#[napi]
pub fn line_diff_json(old_text: String, new_text: String) -> String {
    portix_core::diff::line_diff_json(&old_text, &new_text)
}

/* ------------------------------ log index ----------------------------- */

#[napi(object)]
pub struct NativeSearchHits {
    pub positions: Uint32Array,
    pub truncated: bool,
}

#[napi]
pub struct LogIndex {
    inner: Mutex<Option<Arc<portix_core::log_index::LineIndex>>>,
}

#[napi]
impl LogIndex {
    #[napi(constructor)]
    pub fn new(data: Buffer) -> Self {
        Self {
            inner: Mutex::new(Some(Arc::new(portix_core::log_index::LineIndex::new(
                data.to_vec(),
            )))),
        }
    }

    /// 锁中毒（持锁线程 panic）时就地取回内层数据：这些方法要么签名不允许
    /// 返回 Result（getter / slice），要么语义上「取不到就等于没有」，
    /// 咬牙 abort 整个 Electron 主进程是更差的选择。写法与 CastIndexHandle::index 一致。
    fn guard(&self) -> std::sync::MutexGuard<'_, Option<Arc<portix_core::log_index::LineIndex>>> {
        self.inner.lock().unwrap_or_else(|err| err.into_inner())
    }

    #[napi(getter)]
    pub fn line_count(&self) -> u32 {
        self.guard().as_ref().map_or(0, |index| index.line_count())
    }

    #[napi]
    pub fn slice(&self, start_line: u32, end_line: u32) -> String {
        self.guard()
            .as_ref()
            .map_or_else(String::new, |index| index.slice(start_line, end_line))
    }

    #[napi]
    pub fn search_literal(
        &self,
        query: String,
        case_sensitive: bool,
        limit: u32,
    ) -> NativeSearchHits {
        let index = self.guard().clone();
        let Some(index) = index else {
            return NativeSearchHits {
                positions: Uint32Array::new(Vec::new()),
                truncated: false,
            };
        };
        let hits = index.search_literal(&query, case_sensitive, limit);
        NativeSearchHits {
            positions: hits.positions.into(),
            truncated: hits.truncated,
        }
    }

    /// 后台线程执行，避免 64MB 文档搜索阻塞 Electron 主进程事件循环。
    #[napi]
    pub fn search_literal_async(
        &self,
        query: String,
        case_sensitive: bool,
        limit: u32,
    ) -> AsyncTask<SearchLiteralTask> {
        AsyncTask::new(SearchLiteralTask {
            index: self.guard().clone(),
            query,
            case_sensitive,
            limit,
        })
    }

    #[napi]
    pub fn search_regex(
        &self,
        pattern: String,
        case_sensitive: bool,
        limit: u32,
    ) -> Result<NativeSearchHits> {
        let index = self.guard().clone();
        let Some(index) = index else {
            return Err(Error::from_reason("日志索引已释放"));
        };
        let hits = index
            .search_regex(&pattern, case_sensitive, limit)
            .map_err(Error::from_reason)?;
        Ok(NativeSearchHits {
            positions: hits.positions.into(),
            truncated: hits.truncated,
        })
    }

    /// 显式释放索引：编辑器关闭 / LRU 淘汰时立即归还 Rust 堆内存，
    /// 不依赖 V8 GC 的最终回收时机。已在后台执行的搜索持有 Arc，可安全跑完。
    #[napi]
    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = None;
        }
    }
}

pub struct SearchLiteralTask {
    index: Option<Arc<portix_core::log_index::LineIndex>>,
    query: String,
    case_sensitive: bool,
    limit: u32,
}

impl Task for SearchLiteralTask {
    type Output = portix_core::log_index::SearchHits;
    type JsValue = NativeSearchHits;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(match &self.index {
            Some(index) => index.search_literal(&self.query, self.case_sensitive, self.limit),
            None => portix_core::log_index::SearchHits {
                positions: Vec::new(),
                truncated: false,
            },
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(NativeSearchHits {
            positions: output.positions.into(),
            truncated: output.truncated,
        })
    }
}

#[napi]
pub fn search_literal(
    text: String,
    query: String,
    case_sensitive: bool,
    limit: u32,
) -> NativeSearchHits {
    let hits = portix_core::log_index::search_literal(
        text.as_bytes(),
        query.as_bytes(),
        case_sensitive,
        limit,
    );
    NativeSearchHits {
        positions: hits.positions.into(),
        truncated: hits.truncated,
    }
}

#[napi]
pub fn search_regex(
    text: String,
    pattern: String,
    case_sensitive: bool,
    limit: u32,
) -> Result<NativeSearchHits> {
    let hits = portix_core::log_index::search_regex(
        text.as_bytes(),
        &pattern,
        case_sensitive,
        limit,
    )
    .map_err(Error::from_reason)?;
    Ok(NativeSearchHits {
        positions: hits.positions.into(),
        truncated: hits.truncated,
    })
}

#[napi]
pub fn match_rules(
    text: String,
    patterns: Vec<String>,
    case_sensitive: bool,
    limit_per_rule: u32,
) -> Uint32Array {
    portix_core::log_index::search_rules(
        text.as_bytes(),
        &patterns,
        case_sensitive,
        limit_per_rule,
    )
    .into()
}

/* ---------------------------- cast index ------------------------------ */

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

/* --------------------------------- zip -------------------------------- */

#[napi(object)]
pub struct NativeZipEntry {
    pub name: String,
    pub data: Buffer,
}

#[napi]
pub fn zip_entry_name(raw: String) -> String {
    portix_core::zip_ops::entry_name(&raw)
}

#[napi]
pub fn create_zip(entries: Vec<NativeZipEntry>, now_ms: f64) -> Result<Buffer> {
    let entries: Vec<portix_core::zip_ops::ZipEntry> = entries
        .into_iter()
        .map(|entry| portix_core::zip_ops::ZipEntry {
            name: entry.name,
            data: entry.data.to_vec(),
        })
        .collect();
    portix_core::zip_ops::create_zip(&entries, now_ms)
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

/* ----------------------------- local walk ----------------------------- */

#[napi(object)]
pub struct NativeWalkSummary {
    pub files: u32,
    pub bytes: f64,
    pub links: u32,
    pub truncated: bool,
}

#[napi]
pub fn walk_summary(root: String, limit: u32) -> AsyncTask<WalkSummaryTask> {
    AsyncTask::new(WalkSummaryTask { root, limit })
}

pub struct WalkSummaryTask {
    root: String,
    limit: u32,
}

impl Task for WalkSummaryTask {
    type Output = portix_core::local_walk::WalkSummary;
    type JsValue = NativeWalkSummary;

    fn compute(&mut self) -> Result<Self::Output> {
        portix_core::local_walk::walk_summary(&self.root, self.limit).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(NativeWalkSummary {
            files: output.files,
            bytes: output.bytes as f64,
            links: output.links,
            truncated: output.truncated,
        })
    }
}

/* ------------------------------ recorder ------------------------------ */

#[napi(object)]
pub struct NativeTextLogChunk {
    pub text: String,
    #[napi(js_name = "atLineStart")]
    pub at_line_start: bool,
}

#[napi]
pub fn strip_ansi(text: String) -> String {
    portix_core::recorder::strip_ansi(&text)
}

#[napi]
pub fn format_text_log(
    data: String,
    is_input: bool,
    with_timestamp: bool,
    at_line_start: bool,
    clock: String,
) -> NativeTextLogChunk {
    let chunk = portix_core::recorder::format_text_log(
        &data,
        is_input,
        with_timestamp,
        at_line_start,
        &clock,
    );
    NativeTextLogChunk {
        text: chunk.text,
        at_line_start: chunk.at_line_start,
    }
}

/* ------------------------------ net scan ------------------------------ */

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

/* -------------------------------- serial ------------------------------- */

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

/* ------------------------------- zmodem ------------------------------- */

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
    inner: Arc<Mutex<Option<portix_core::zmodem::ZmodemSession>>>,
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

enum ZmodemTaskOp {
    Feed(Vec<u8>),
    AcceptReceive(u32),
    SkipReceive,
    StartSend(Vec<portix_core::zmodem::ZmodemFileInfo>),
    SubmitFile(Vec<u8>),
    FileWritten(u32),
    Abort,
    Timeout,
}

pub struct ZmodemPumpTask {
    inner: Arc<Mutex<Option<portix_core::zmodem::ZmodemSession>>>,
    op: ZmodemTaskOp,
}

impl Task for ZmodemPumpTask {
    type Output = portix_core::zmodem::ZmodemFeedResult;
    type JsValue = NativeZmodemPumpResult;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("ZMODEM 句柄已失效"))?;
        let session = guard
            .as_mut()
            .ok_or_else(|| Error::from_reason("ZMODEM 会话已关闭"))?;
        let result = match &self.op {
            ZmodemTaskOp::Feed(bytes) => Ok(session.feed(bytes)),
            ZmodemTaskOp::AcceptReceive(offset) => session.accept_receive(*offset),
            ZmodemTaskOp::SkipReceive => session.skip_receive(),
            ZmodemTaskOp::StartSend(files) => session.start_send(files.clone()),
            ZmodemTaskOp::SubmitFile(bytes) => session.submit_file(bytes),
            ZmodemTaskOp::FileWritten(bytes) => session.file_written(*bytes as usize),
            ZmodemTaskOp::Abort => Ok(session.abort()),
            ZmodemTaskOp::Timeout => Ok(session.timeout()),
        };
        result.map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output.into())
    }
}

pub struct ZmodemFlushTask {
    inner: Arc<Mutex<Option<portix_core::zmodem::ZmodemSession>>>,
}

impl Task for ZmodemFlushTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("ZMODEM 句柄已失效"))?;
        let session = guard
            .as_mut()
            .ok_or_else(|| Error::from_reason("ZMODEM 会话已关闭"))?;
        Ok(session.flush_pending())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
impl NativeZmodemSession {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Some(portix_core::zmodem::ZmodemSession::new(true)))),
        }
    }

    #[napi]
    pub fn feed(&self, bytes: Buffer) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::Feed(bytes.to_vec()),
        }))
    }

    #[napi]
    pub fn flush_pending(&self) -> Result<AsyncTask<ZmodemFlushTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemFlushTask {
            inner: Arc::clone(&self.inner),
        }))
    }

    #[napi(js_name = "acceptReceive")]
    pub fn accept_receive(&self, offset: u32) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::AcceptReceive(offset),
        }))
    }

    #[napi(js_name = "skipReceive")]
    pub fn skip_receive(&self) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::SkipReceive,
        }))
    }

    #[napi(js_name = "startSend")]
    pub fn start_send(&self, files: Vec<NativeZmodemFileInfo>) -> Result<AsyncTask<ZmodemPumpTask>> {
        let files = files
            .into_iter()
            .map(|file| portix_core::zmodem::ZmodemFileInfo {
                name: file.name,
                size: file.size,
                modified: file.mtime,
                mode: file.mode,
            })
            .collect();
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::StartSend(files),
        }))
    }

    #[napi(js_name = "submitFile")]
    pub fn submit_file(&self, bytes: Buffer) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::SubmitFile(bytes.to_vec()),
        }))
    }

    #[napi(js_name = "fileWritten")]
    pub fn file_written(&self, bytes: u32) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::FileWritten(bytes),
        }))
    }

    #[napi]
    pub fn abort(&self) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::Abort,
        }))
    }

    #[napi]
    pub fn timeout(&self) -> Result<AsyncTask<ZmodemPumpTask>> {
        self.ensure_open()?;
        Ok(AsyncTask::new(ZmodemPumpTask {
            inner: Arc::clone(&self.inner),
            op: ZmodemTaskOp::Timeout,
        }))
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

impl NativeZmodemSession {
    fn ensure_open(&self) -> Result<()> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| Error::from_reason("ZMODEM 句柄已失效"))?;
        if guard.is_none() {
            return Err(Error::from_reason("ZMODEM 会话已关闭"));
        }
        Ok(())
    }
}

