//! 共享模板的预览缓存（页数、尺寸、缩略图，打不开的原因）：`%LOCALAPPDATA%\MagPDF\template-cache\`。读一份预览要请
//! 引擎打开整个文件，网络盘上慢，所以看过的记下来。
//!
//! 一份模板一个缓存文件（按完整路径），里面记着做缓存时的完整路径、大小、修改时间合起来的 SHA-256，对不上就当没有；
//! 同一份只记最新的。读不出来、坏了的缓存当没有。超过 [`MAX_ENTRIES`] 个时删最旧的。

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use magpdf_ipc::messages::TemplatePreview;
use serde::{Deserialize, Serialize};

use crate::shared_templates::hex_digest;
use crate::template_docs::{Stamp, path_key};

/// 最多记几份。
const MAX_ENTRIES: usize = 1000;
/// 一个缓存文件最大多少字节（缩略图是 192 像素的 PNG，远小于这个数）。
const MAX_ENTRY_BYTES: u64 = 1024 * 1024;

/// 看过一份共享模板的结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Preview {
    Ready(TemplatePreview),
    /// 有打开密码：看不到页数和缩略图。
    Locked,
    /// 当不了模板的原因，可以直接给用户看。
    Problem(String),
}

#[derive(Serialize, Deserialize)]
struct Cached {
    key: String,
    preview: Preview,
}

#[derive(Debug, Clone)]
pub(crate) struct PreviewCache {
    dir: PathBuf,
}

impl PreviewCache {
    pub(crate) fn new(local: &Path) -> Self {
        Self {
            dir: local.join("template-cache"),
        }
    }

    /// `path` 这份文件（现在是 `stamp` 这样）记着的结果。
    pub(crate) fn get(&self, path: &Path, stamp: Stamp) -> Option<Preview> {
        let mut bytes = Vec::new();
        File::open(self.file(path))
            .ok()?
            .take(MAX_ENTRY_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > MAX_ENTRY_BYTES {
            return None;
        }
        let cached: Cached = serde_json::from_slice(&bytes).ok()?;
        (cached.key == key(path, stamp)).then_some(cached.preview)
    }

    /// 记下来。写不成只记日志：下次重新读就是。
    pub(crate) fn put(&self, path: &Path, stamp: Stamp, preview: &Preview) {
        let cached = Cached {
            key: key(path, stamp),
            preview: preview.clone(),
        };
        if let Err(error) = self.write(&self.file(path), &cached) {
            tracing::warn!("模板预览缓存没写成：{error}");
        }
        self.prune(MAX_ENTRIES);
    }

    pub(crate) fn remove(&self, path: &Path) {
        let _ = fs::remove_file(self.file(path));
    }

    /// 改名、挪分类之后把记着的结果挪到新路径上（内容没变，大小、修改时间还是原来的）。
    pub(crate) fn moved(&self, from: &Path, to: &Path, stamp: Stamp) {
        if let Some(preview) = self.get(from, stamp) {
            self.remove(from);
            self.put(to, stamp, &preview);
        }
    }

    fn file(&self, path: &Path) -> PathBuf {
        self.dir
            .join(format!("{}.json", hex_digest(&path_key(path), 32)))
    }

    /// 写临时文件再改名：另一个 MagPDF 同时在读时，读到的要么是老的要么是新的。
    fn write(&self, file: &Path, cached: &Cached) -> io::Result<()> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!(
            ".{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let written = File::create(&tmp)
            .and_then(|mut out| out.write_all(&serde_json::to_vec(cached)?))
            .and_then(|()| fs::rename(&tmp, file));
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        written
    }

    /// 超过 `limit` 个时删掉最旧的。只删自己写的 `.json`。
    fn prune(&self, limit: usize) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut cached: Vec<_> = entries
            .flatten()
            .filter(|entry| {
                entry
                    .path()
                    .extension()
                    .is_some_and(|extension| extension == "json")
            })
            .map(|entry| {
                let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
                (modified, entry.path())
            })
            .collect();
        if cached.len() <= limit {
            return;
        }
        cached.sort();
        for (_, path) in &cached[..cached.len() - limit] {
            let _ = fs::remove_file(path);
        }
    }
}

/// 缓存认的是哪一版文件：完整路径（小写）、大小、修改时间合起来的 SHA-256。
fn key(path: &Path, stamp: Stamp) -> String {
    hex_digest(
        &format!("{}\n{}\n{}", path_key(path), stamp.size, stamp.modified),
        64,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview(pages: u32) -> Preview {
        Preview::Ready(TemplatePreview {
            page_count: pages,
            page_width: 100.0,
            page_height: 150.0,
            thumbnail: Some("aGk=".to_owned()),
            overlay: false,
        })
    }

    fn pages(found: Option<Preview>) -> Option<u32> {
        match found {
            Some(Preview::Ready(preview)) => Some(preview.page_count),
            _ => None,
        }
    }

    #[test]
    fn only_the_latest_result_for_the_same_file_counts() {
        let root = std::env::temp_dir().join(format!("magpdf-preview-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let cache = PreviewCache::new(&root);
        let file = Path::new(r"D:\共享\提单.pdf");
        let old = Stamp {
            size: 10,
            modified: 1,
        };
        let new = Stamp {
            size: 10,
            modified: 2,
        };
        assert!(cache.get(file, old).is_none());
        cache.put(file, old, &preview(1));
        assert_eq!(
            pages(cache.get(Path::new("d:/共享/提单.PDF"), old)),
            Some(1)
        );
        assert!(cache.get(file, new).is_none(), "改过的文件不认");
        cache.put(file, new, &Preview::Locked);
        assert!(matches!(cache.get(file, new), Some(Preview::Locked)));
        assert!(cache.get(file, old).is_none(), "同一份只记最新的");
        cache.put(file, new, &Preview::Problem("坏了".to_owned()));
        assert!(matches!(cache.get(file, new), Some(Preview::Problem(why)) if why == "坏了"));

        let moved = Path::new(r"D:\共享\新名字.pdf");
        cache.moved(file, moved, new);
        assert!(cache.get(file, new).is_none());
        assert!(matches!(cache.get(moved, new), Some(Preview::Problem(_))));

        // 坏了的当没有
        fs::write(cache.file(moved), b"{ not json").unwrap();
        assert!(cache.get(moved, new).is_none());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_oldest_entries_are_dropped_past_the_limit() {
        let root = std::env::temp_dir().join(format!("magpdf-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let cache = PreviewCache::new(&root);
        let stamp = Stamp {
            size: 1,
            modified: 1,
        };
        let files: Vec<_> = (0..5)
            .map(|i| PathBuf::from(format!(r"D:\s\{i}.pdf")))
            .collect();
        for file in &files {
            cache.put(file, stamp, &preview(1));
            // 修改时间要分得出先后
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        cache.prune(3);
        let kept: Vec<bool> = files
            .iter()
            .map(|file| cache.get(file, stamp).is_some())
            .collect();
        assert_eq!(kept, [false, false, true, true, true]);
        fs::remove_dir_all(&root).unwrap();
    }
}
