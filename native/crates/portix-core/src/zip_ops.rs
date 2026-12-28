use std::io::Write;

use crc32fast::Hasher;
use flate2::write::DeflateEncoder;
use flate2::Compression;

pub struct ZipEntry {
    pub name: String,
    pub data: Vec<u8>,
}

/// 与 TS `zipEntryName` 逐字符一致：斜杠分段、空段丢弃、控制字符与
/// Windows 非法字符替换为 `_`、尾随点/空格剥掉、`..` 段变 `_`。
pub fn entry_name(raw: &str) -> String {
    let mut segments = Vec::new();
    for seg in raw.replace('\\', "/").split('/') {
        if seg.is_empty() {
            continue;
        }
        let mut cleaned = String::with_capacity(seg.len());
        for ch in seg.chars() {
            let illegal = matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*')
                || (ch as u32) <= 0x1f
                || ch == '\u{7f}';
            cleaned.push(if illegal { '_' } else { ch });
        }
        while cleaned.ends_with('.') || cleaned.ends_with(' ') {
            cleaned.pop();
        }
        if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
            cleaned = "_".to_string();
        } else if is_reserved_device(&cleaned) {
            cleaned = format!("_{cleaned}");
        }
        segments.push(cleaned);
    }
    let out = segments.join("/");
    if out.is_empty() {
        "file".to_string()
    } else {
        out
    }
}

fn is_reserved_device(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or(name).to_ascii_lowercase();
    matches!(base.as_str(), "con" | "prn" | "aux" | "nul")
        || (base.len() == 4
            && (base.starts_with("com") || base.starts_with("lpt"))
            && base.as_bytes()[3].is_ascii_digit()
            && base.as_bytes()[3] != b'0')
}

fn dos_date_time(now_ms: f64) -> (u16, u16) {
    let secs = (now_ms / 1000.0).floor() as i64;
    let (year, month, day, hour, minute, second) = civil_from_unix(secs);
    let year = year.max(1980);
    let date = (((year - 1980) as u16) << 9) | ((month as u16) << 5) | day as u16;
    let time = ((hour as u16) << 11) | ((minute as u16) << 5) | ((second as u16) >> 1);
    (time, date)
}

/// 简单的 UTC 拆解；ZIP 的 DOS 时间没有时区概念，这里统一用 UTC，
/// 只影响归档里显示的时间，不影响解压内容。
fn civil_from_unix(secs: i64) -> (i32, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = (rem / 3600) as u32;
    let minute = ((rem % 3600) / 60) as u32;
    let second = (rem % 60) as u32;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year as i32, m as u32, d as u32, hour, minute, second)
}

/// 打包上限：EOCD 里的条目数是 u16，超过 65535 只能截断字段，
/// 出来的包在解压侧表现为「少文件」而不是报错。这里直接拒绝，别产出坏包。
const ZIP_MAX_ENTRIES: usize = 65_535;

/// 建 zip。
///
/// 返回 Result 而不是直接 panic：调用方是 Electron 主进程，
/// native/Cargo.toml 开了 panic = "abort"，任何一处 panic 都会让整个应用
/// 凭空消失（无崩溃窗口、无日志、无退出码），用户只看到「点备份，程序没了」。
pub fn create_zip(entries: &[ZipEntry], now_ms: f64) -> Result<Vec<u8>, String> {
    if entries.len() > ZIP_MAX_ENTRIES {
        return Err(format!(
            "备份文件数量 {} 超过 ZIP 上限 {}，请分批备份",
            entries.len(),
            ZIP_MAX_ENTRIES
        ));
    }
    let (time, date) = dos_date_time(now_ms);
    let mut out = Vec::new();
    let mut central = Vec::new();

    for entry in entries {
        let name = entry_name(&entry.name);
        let name_bytes = name.as_bytes();
        let name_len = u16::try_from(name_bytes.len())
            .map_err(|_| format!("文件名字节长度 {} 超过 ZIP 上限 {}", name_bytes.len(), u16::MAX))?;
        let orig_len = u32::try_from(entry.data.len())
            .map_err(|_| format!("文件 {} 大小超过 ZIP 4GB 上限", name))?;
        let mut hasher = Hasher::new();
        hasher.update(&entry.data);
        let crc = hasher.finalize();

        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(&entry.data)
            .map_err(|e| format!("压缩 {} 失败：{e}", name))?;
        let compressed = encoder
            .finish()
            .map_err(|e| format!("压缩 {} 收尾失败：{e}", name))?;
        let comp_len = u32::try_from(compressed.len())
            .map_err(|_| format!("文件 {} 压缩后大小超过 ZIP 4GB 上限", name))?;
        let local_start = u32::try_from(out.len())
            .map_err(|_| "归档体积超过 ZIP 4GB 上限".to_string())?;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0x0800u16.to_le_bytes());
        out.extend_from_slice(&8u16.to_le_bytes());
        out.extend_from_slice(&time.to_le_bytes());
        out.extend_from_slice(&date.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&comp_len.to_le_bytes());
        out.extend_from_slice(&orig_len.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&compressed);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&8u16.to_le_bytes());
        central.extend_from_slice(&time.to_le_bytes());
        central.extend_from_slice(&date.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&comp_len.to_le_bytes());
        central.extend_from_slice(&orig_len.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&(0o644u32 << 16).to_le_bytes());
        central.extend_from_slice(&local_start.to_le_bytes());
        central.extend_from_slice(name_bytes);

    }

    let central_start =
        u32::try_from(out.len()).map_err(|_| "归档体积超过 ZIP 4GB 上限".to_string())?;
    let central_len =
        u32::try_from(central.len()).map_err(|_| "中央目录超过 ZIP 4GB 上限".to_string())?;
    let entry_count =
        u16::try_from(entries.len()).map_err(|_| "归档条目数超过 ZIP u16 上限".to_string())?;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&central_len.to_le_bytes());
    out.extend_from_slice(&central_start.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zip_slip_segments_are_cleaned() {
        assert_eq!(entry_name("配置备份/b1//etc/nginx.conf"), "配置备份/b1/etc/nginx.conf");
        assert_eq!(entry_name(".. "), "_");
        assert_eq!(entry_name("/C:/Windows/win.ini"), "C_/Windows/win.ini");
        assert_eq!(entry_name("/"), "file");
    }

    #[test]
    fn empty_zip_has_eocd() {
        let zip = create_zip(&[], 0.0).expect("空包必须成功");
        assert_eq!(&zip[..4], &0x0605_4b50u32.to_le_bytes());
    }

    #[test]
    fn too_many_entries_is_rejected() {
        // 65536 个条目：旧实现会把 EOCD 的条目数截断成 0，解压侧看不到任何文件。
        let entries: Vec<ZipEntry> = (0..65_536)
            .map(|i| ZipEntry {
                name: format!("f{i}"),
                data: Vec::new(),
            })
            .collect();
        assert!(create_zip(&entries, 0.0).is_err());
    }

    #[test]
    fn overly_long_entry_name_is_rejected() {
        let entries = vec![ZipEntry {
            name: "a".repeat(u16::MAX as usize + 1),
            data: Vec::new(),
        }];
        assert!(create_zip(&entries, 0.0).is_err());
    }
}

