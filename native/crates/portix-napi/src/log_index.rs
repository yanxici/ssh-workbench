use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::Task;
use napi_derive::napi;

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
