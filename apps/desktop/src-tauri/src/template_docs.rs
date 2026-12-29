//! 开着的文档是不是模板（《交互设计》6.2“编辑模板”）：只比路径认。是模板的，交给界面的 `DocInfo` 填上
//! `template`，我的模板（文件都叫 `template.pdf`）的标题换成“名称.pdf”。凡是要把我的模板的名字交给界面的地方
//! （标题、`doc.save` 的返回值、`doc.saved` 事件、密码框、崩溃恢复清单）都用 [`file_title`]。
//!
//! 编辑共享模板时另记着打开时文件的大小和修改时间（[`Stamps`]），存盘前对一下：打开之后别人改过就不盖掉。这些记录
//! 写在恢复文件旁边的 `stamps-<PID>.json` 里，主进程被结束、下次从自动备份恢复时照样对得上。

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::UNIX_EPOCH;

use magpdf_ipc::messages::{DocInfo, DocTemplate};
use serde::{Deserialize, Serialize};

use crate::shared_templates;
use crate::template_library::TemplateLibrary;

/// 比较路径用的写法（Windows 的路径不分大小写）：`/` 当 `\`，去掉 `\\?\` 前缀、多余的分隔符和末尾的斜杠，`.`、`..`
/// 按字面消掉，全部小写。只在字符串上做，不碰磁盘：打开网络盘上的文件不能因为认模板变慢。
pub(crate) fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    let plain = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        text
    };
    // `GetFullPathNameW`：只按字符串整理（相对路径按当前目录补全），不碰磁盘
    let full =
        std::path::absolute(&plain).map_or(plain, |full| full.to_string_lossy().into_owned());
    full.trim_end_matches('\\').to_lowercase()
}

/// 两个目录是不是同一个，或者一个包着另一个。按字面比一次，解析过链接的再比一次（碰磁盘，添加共享文件夹时才用）。
pub(crate) fn nested(a: &Path, b: &Path) -> bool {
    let within = |inner: &str, outer: &str| {
        inner
            .strip_prefix(outer)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('\\'))
    };
    let keys = |path: &Path| {
        [
            Some(path_key(path)),
            fs::canonicalize(path).ok().map(|real| path_key(&real)),
        ]
    };
    let (a, b) = (keys(a), keys(b));
    a.iter()
        .flatten()
        .any(|a| b.iter().flatten().any(|b| within(a, b) || within(b, a)))
}

/// 一份开着的文档是哪种模板。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TemplateDoc {
    /// 我的模板：模板库里的 `<编号>\template.pdf`。
    Mine { id: String, name: String },
    /// 共享文件夹里的 PDF：文件名就是模板名。
    Shared { name: String },
}

/// `path` 这份文件是哪种模板；`folders` 是设置里的共享文件夹。
pub(crate) fn recognize(
    library: &TemplateLibrary,
    folders: &[PathBuf],
    path: &Path,
) -> Option<TemplateDoc> {
    if let Some((id, name)) = library.template_at(path) {
        return Some(TemplateDoc::Mine { id, name });
    }
    let key = path_key(path);
    folders
        .iter()
        .any(|folder| shared_templates::contains_template(&path_key(folder), &key))
        .then(|| TemplateDoc::Shared {
            name: shared_templates::template_name(path),
        })
}

/// 我的模板给用户看的文件名（磁盘上都叫 `template.pdf`，哪里都不该让用户看到）。
pub(crate) fn file_title(name: &str) -> String {
    format!("{name}.pdf")
}

/// 按认出来的结果改 `DocInfo`：填上（或去掉）`template`，我的模板的标题换成“名称.pdf”。
pub(crate) fn label(doc: &mut DocInfo, template: Option<TemplateDoc>) {
    doc.template = match template {
        Some(TemplateDoc::Mine { name, .. }) => {
            doc.title = file_title(&name);
            Some(DocTemplate {
                name,
                shared: false,
            })
        }
        Some(TemplateDoc::Shared { name }) => Some(DocTemplate { name, shared: true }),
        None => None,
    };
}

/// 文件的大小和修改时间（Unix 纳秒）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Stamp {
    pub(crate) size: u64,
    pub(crate) modified: u64,
}

impl Stamp {
    pub(crate) fn of(metadata: &fs::Metadata) -> Self {
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |since| {
                u64::try_from(since.as_nanos()).unwrap_or(u64::MAX)
            });
        Self {
            size: metadata.len(),
            modified,
        }
    }

    /// 读磁盘上这个文件现在的大小和修改时间。
    pub(crate) fn read(path: &Path) -> io::Result<Self> {
        fs::metadata(path).map(|metadata| Self::of(&metadata))
    }
}

/// 开着的共享模板打开时（存过之后是存好时）的样子，按 [`path_key`]。
#[derive(Debug)]
pub(crate) struct Stamps {
    /// 这一次运行写的那个文件。
    file: PathBuf,
    entries: Mutex<HashMap<String, Stamp>>,
    /// 以前没有正常退出的运行留下的文件，崩溃恢复答复过之后删。
    previous: Mutex<Vec<PathBuf>>,
}

impl Stamps {
    /// 读 `dir` 里以前的运行留下的记录并进来（新的盖旧的）；`alive` 判断那个 PID 是不是还在运行的 MagPDF，在运行
    /// 的不动。
    pub(crate) fn load(dir: &Path, alive: impl Fn(u32) -> bool) -> Self {
        let own = std::process::id();
        let file = dir.join(format!("stamps-{own}.json"));
        let mut found: Vec<_> = fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|entry| {
                        entry
                            .file_name()
                            .to_str()
                            .and_then(owner)
                            // 自己的 PID 只能是以前的进程留下的
                            .is_some_and(|pid| pid == own || !alive(pid))
                    })
                    .map(|entry| {
                        let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
                        (modified, entry.path())
                    })
                    .collect()
            })
            .unwrap_or_default();
        found.sort();
        let mut entries = HashMap::new();
        for (_, path) in &found {
            if let Some(read) = fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<HashMap<String, Stamp>>(&bytes).ok())
            {
                entries.extend(read);
            }
        }
        let stamps = Self {
            previous: Mutex::new(
                found
                    .into_iter()
                    .map(|(_, path)| path)
                    .filter(|path| *path != file)
                    .collect(),
            ),
            file,
            entries: Mutex::new(entries),
        };
        stamps.write(&stamps.lock());
        stamps
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Stamp>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn get(&self, path: &Path) -> Option<Stamp> {
        self.lock().get(&path_key(path)).copied()
    }

    pub(crate) fn set(&self, path: &Path, stamp: Stamp) {
        let mut entries = self.lock();
        entries.insert(path_key(path), stamp);
        self.write(&entries);
    }

    pub(crate) fn remove(&self, path: &Path) {
        let mut entries = self.lock();
        if entries.remove(&path_key(path)).is_some() {
            self.write(&entries);
        }
    }

    /// 只留下 `keep` 里这几份的记录（崩溃恢复答复过之后、正常退出时用）。
    pub(crate) fn retain<'a>(&self, keep: impl IntoIterator<Item = &'a Path>) {
        let keep: Vec<String> = keep.into_iter().map(path_key).collect();
        let mut entries = self.lock();
        entries.retain(|key, _| keep.contains(key));
        self.write(&entries);
    }

    /// 以前的运行留下的记录文件删掉（里面要用的已经并进了这一次的）。
    pub(crate) fn discard_previous(&self) {
        let previous =
            std::mem::take(&mut *self.previous.lock().unwrap_or_else(PoisonError::into_inner));
        for file in previous {
            let _ = fs::remove_file(file);
        }
    }

    /// 写临时文件后改名；清单空了就删掉文件。写不成记日志：最多是这次不能发现别人改过。
    fn write(&self, entries: &HashMap<String, Stamp>) {
        let result = if entries.is_empty() {
            match fs::remove_file(&self.file) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            }
        } else {
            let tmp = self.file.with_extension("json.tmp");
            serde_json::to_vec(entries)
                .map_err(io::Error::from)
                .and_then(|bytes| fs::write(&tmp, bytes))
                .and_then(|()| fs::rename(&tmp, &self.file))
        };
        if let Err(error) = result {
            tracing::warn!("共享模板的打开记录没写成：{error}");
        }
    }
}

/// `stamps-<PID>.json` 里的 PID。
fn owner(name: &str) -> Option<u32> {
    name.strip_prefix("stamps-")?
        .strip_suffix(".json")?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_file_written_differently_has_one_key() {
        let key = path_key(Path::new(r"C:\Dir\子目录\a.pdf"));
        assert_eq!(key, r"c:\dir\子目录\a.pdf");
        for path in [
            "c:/dir/子目录/A.PDF",
            r"\\?\C:\Dir\子目录\a.pdf",
            r"C:\Dir\\子目录\.\a.pdf",
            r"C:\Dir\别的\..\子目录\a.pdf",
        ] {
            assert_eq!(path_key(Path::new(path)), key, "{path}");
        }
        assert_eq!(
            path_key(Path::new(r"D:\共享\")),
            path_key(Path::new("d:/共享"))
        );
        assert_eq!(
            path_key(Path::new(r"\\?\UNC\server\share\x.pdf")),
            path_key(Path::new(r"\\Server\Share\x.pdf"))
        );
    }

    fn info(path: &str, title: &str) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_owned(),
            title: title.to_owned(),
            page_count: 1,
            page_width: 0.0,
            page_height: 0.0,
            unsaved: false,
            version: 0,
            draft: None,
            signed: None,
            encrypted: None,
            permissions: None,
            template: None,
            tagged: None,
            form_fields: None,
            pdfa: None,
        }
    }

    #[test]
    fn my_templates_show_their_name_instead_of_template_pdf() {
        let mut doc = info(r"C:\x\template.pdf", "template.pdf");
        label(
            &mut doc,
            Some(TemplateDoc::Mine {
                id: "1-2-3".to_owned(),
                name: "箱唛/A:1".to_owned(),
            }),
        );
        assert_eq!(doc.title, "箱唛/A:1.pdf");
        assert_eq!(
            doc.template,
            Some(DocTemplate {
                name: "箱唛/A:1".to_owned(),
                shared: false
            })
        );
        // 另存到别处之后：标题是新的文件名，模板的标记去掉
        doc.title = "另存的.pdf".to_owned();
        label(&mut doc, None);
        assert_eq!((doc.title.as_str(), &doc.template), ("另存的.pdf", &None));
        // 共享模板的标题本来就是文件名
        let mut shared = info(r"D:\s\提单.pdf", "提单.pdf");
        label(
            &mut shared,
            Some(TemplateDoc::Shared {
                name: "提单".to_owned(),
            }),
        );
        assert_eq!(shared.title, "提单.pdf");
        assert!(
            shared
                .template
                .is_some_and(|t| t.shared && t.name == "提单")
        );
    }

    #[test]
    fn stamps_survive_the_process_that_wrote_them() {
        let dir = std::env::temp_dir().join(format!("magpdf-stamps-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let shared = dir.join("a.pdf");
        fs::write(&shared, b"1234").unwrap();
        let stamp = Stamp::read(&shared).unwrap();
        assert_eq!(stamp.size, 4);
        // 别的进程（在运行的不读；结束了的读进来）
        fs::write(
            dir.join("stamps-4000000001.json"),
            serde_json::to_vec(&HashMap::from([(path_key(&shared), stamp)])).unwrap(),
        )
        .unwrap();
        let ignored = Stamps::load(&dir, |_| true);
        assert_eq!(ignored.get(&shared), None);

        let stamps = Stamps::load(&dir, |_| false);
        let upper = PathBuf::from(shared.to_string_lossy().to_uppercase());
        assert_eq!(stamps.get(&upper), Some(stamp), "路径不分大小写");
        stamps.discard_previous();
        assert!(!dir.join("stamps-4000000001.json").exists());
        assert!(stamps.file.exists(), "并进来的记在自己的文件里");
        stamps.retain(std::iter::empty());
        assert!(!stamps.file.exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
