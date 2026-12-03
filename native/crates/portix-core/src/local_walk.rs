use std::fs;

use walkdir::WalkDir;

pub struct WalkSummary {
    pub files: u32,
    pub bytes: u64,
    pub links: u32,
    pub truncated: bool,
}

/// 本地目录遍历统计。
///
/// - 不跟随符号链接/junction，避免目录环；
/// - 命中 `limit` 立刻停，`truncated` 让 UI 说「至少 N 个」；
/// - 单个条目 stat 失败静默跳过，与现有 `walkLocal + fs.stat().catch()` 一致。
pub fn walk_summary(root: &str, limit: u32) -> Result<WalkSummary, String> {
    let mut files = 0u32;
    let mut bytes = 0u64;
    let mut links = 0u32;
    // follow_links=false 时 walkdir 不会钻进符号链接目录，但仍然会把链接
    // 本身作为一个条目交出来 —— 正好用来计数并跳过，不需要 filter_entry
    // （filter_entry 会在遍历前把条目吞掉，links 永远统计不到）。
    let walker = WalkDir::new(root).follow_links(false).into_iter();

    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().is_symlink() {
            links += 1;
            continue;
        }
        if entry.file_type().is_dir() {
            continue;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        files += 1;
        if let Ok(meta) = fs::metadata(entry.path()) {
            bytes = bytes.saturating_add(meta.len());
        }
        if limit > 0 && files >= limit {
            return Ok(WalkSummary {
                files,
                bytes,
                links,
                truncated: true,
            });
        }
    }

    Ok(WalkSummary {
        files,
        bytes,
        links,
        truncated: false,
    })
}

