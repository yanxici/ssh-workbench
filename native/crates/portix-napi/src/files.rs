use napi::bindgen_prelude::*;
use napi::Task;
use napi_derive::napi;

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
