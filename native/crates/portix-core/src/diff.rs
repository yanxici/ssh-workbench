/// 与 `src/main/util/lineDiff.ts` 完全一致的行级 diff。
///
/// 这里没有直接套 `similar` 的 Myers 输出：旧实现是「前后缀裁剪 + LCS」，
/// 平局时固定选择删除行（`>=`）。换成另一套算法会改变对齐结果，备份对比
/// 页面就会出现「内容没变却多出几行红绿」的噪声。
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiffLine {
    pub kind: &'static str,
    pub text: String,
}

const MAX_CELLS: usize = 1_200_000;

/// 给调用方做「改动占比」摘要的轻量相似度。核心对齐仍走下面的精确 LCS，
/// 这里只复用 `similar` 的行级统计，不参与 DiffLine 的生成。
pub fn similarity_ratio(old_text: &str, new_text: &str) -> f32 {
    similar::TextDiff::from_lines(old_text, new_text).ratio()
}

pub fn line_diff(old_text: &str, new_text: &str) -> Vec<DiffLine> {
    line_diff_refs(old_text, new_text)
        .into_iter()
        .map(|(kind, text)| DiffLine {
            kind,
            text: text.to_string(),
        })
        .collect()
}

/// 借用原文切片的 Diff。Napi 只回传 JSON 时用这条路径，
/// 避免 5 万行先复制成 5 万个 String 再序列化。
pub fn line_diff_refs<'a>(old_text: &'a str, new_text: &'a str) -> Vec<(&'static str, &'a str)> {
    let a: Vec<&str> = if old_text.is_empty() {
        Vec::new()
    } else {
        old_text.split('\n').collect()
    };
    let b: Vec<&str> = if new_text.is_empty() {
        Vec::new()
    } else {
        new_text.split('\n').collect()
    };

    let mut start = 0usize;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }

    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }

    let mut out = Vec::with_capacity(a.len().max(b.len()));
    for line in &a[..start] {
        out.push(("same", *line));
    }

    let mid_a = &a[start..end_a];
    let mid_b = &b[start..end_b];

    if mid_a.is_empty() {
        for line in mid_b {
            out.push(("add", *line));
        }
    } else if mid_b.is_empty() {
        for line in mid_a {
            out.push(("del", *line));
        }
    } else if mid_a.len().saturating_mul(mid_b.len()) > MAX_CELLS {
        for line in mid_a {
            out.push(("del", *line));
        }
        for line in mid_b {
            out.push(("add", *line));
        }
    } else {
        out.extend(lcs_diff(mid_a, mid_b));
    }

    for line in &a[end_a..] {
        out.push(("same", *line));
    }
    out
}

/// JSON 形态的 Diff 输出。
///
/// napi 逐个对象/字符串回传 5 万行时，FFI 往返本身比算法还慢；一次性
/// 序列化成 JSON 再让 V8 `JSON.parse`，同机基准能快一个数量级。
pub fn line_diff_json(old_text: &str, new_text: &str) -> String {
    #[derive(Serialize)]
    struct OutLine<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        text: &'a str,
    }
    let lines = line_diff_refs(old_text, new_text);
    let out: Vec<OutLine> = lines
        .into_iter()
        .map(|(kind, text)| OutLine {
            kind,
            text,
        })
        .collect();
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_string())
}

fn lcs_diff<'a>(a: &[&'a str], b: &[&'a str]) -> Vec<(&'static str, &'a str)> {
    let n = a.len();
    let m = b.len();
    let width = m + 1;
    let mut dp = vec![0i32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * width + j] = if a[i] == b[j] {
                dp[(i + 1) * width + j + 1] + 1
            } else {
                dp[(i + 1) * width + j].max(dp[i * width + j + 1])
            };
        }
    }

    let mut out = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i] == b[j] {
            out.push(("same", a[i]));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * width + j] >= dp[i * width + j + 1] {
            out.push(("del", a[i]));
            i += 1;
        } else {
            out.push(("add", b[j]));
            j += 1;
        }
    }
    while i < n {
        out.push(("del", a[i]));
        i += 1;
    }
    while j < m {
        out.push(("add", b[j]));
        j += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_js_tie_break() {
        let out = line_diff("a\nb\nc", "a\nc");
        assert_eq!(out.iter().map(|l| l.kind).collect::<Vec<_>>(), vec!["same", "del", "same"]);
    }

    #[test]
    fn empty_side_has_no_phantom_line() {
        assert!(line_diff("", "").is_empty());
        assert_eq!(line_diff("", "a").len(), 1);
    }
}

