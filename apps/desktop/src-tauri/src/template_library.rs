//! 本机模板及从模板新建的草稿。模板 PDF 和目录信息一起提交，草稿有自己的文件。

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use magpdf_ipc::messages::{ErrorCode, RpcError, TemplatePreview};
use serde::{Deserialize, Serialize};

const PDF: &str = "template.pdf";
const ENTRY: &str = "entry.json";
const MAX_ENTRY_BYTES: u64 = 256 * 1024;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub(crate) struct TemplateLibrary {
    library: PathBuf,
    drafts: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemplateEntry {
    id: String,
    name: String,
    category: String,
    #[serde(flatten)]
    preview: TemplatePreview,
}

impl TemplateLibrary {
    pub(crate) fn new(roaming: &Path, local: &Path) -> Self {
        Self {
            library: roaming.join("templates"),
            drafts: local.join("drafts"),
        }
    }

    pub(crate) fn list(&self) -> Result<Vec<TemplateEntry>, RpcError> {
        let children = match fs::read_dir(&self.library) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            result => result.map_err(library_io)?,
        };
        let mut items = Vec::new();
        for child in children {
            let child = child.map_err(library_io)?;
            let id = child.file_name();
            if let Some(id) = id.to_str().filter(|id| valid_id(id))
                && child.file_type().map_err(library_io)?.is_dir()
            {
                match Self::read_entry(&child.path(), id) {
                    Ok(item) => items.push(item),
                    Err(error) => tracing::warn!("读取模板目录信息失败：{}", error.message),
                }
            }
        }
        items.sort_unstable_by(|a, b| {
            a.category
                .cmp(&b.category)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(items)
    }

    pub(crate) fn prepare_template(
        &self,
        name: &str,
        category: &str,
    ) -> Result<PendingTemplate, RpcError> {
        let name = template_text(name, 100)?;
        if name.is_empty() {
            return Err(invalid("请填写模板名称"));
        }
        let category = template_text(category, 60)?;
        let category = if category.is_empty() {
            "未分类".to_owned()
        } else {
            category
        };
        let (dir, id, _) = reserve_directory(&self.library, ".saving-").map_err(library_io)?;
        Ok(PendingTemplate {
            dir,
            target: self.library.join(&id),
            id,
            name,
            category,
        })
    }

    pub(crate) fn template_path(&self, id: &str) -> Result<PathBuf, RpcError> {
        if !valid_id(id) {
            return Err(invalid("模板编号不合法"));
        }
        let dir = self.library.join(id);
        Self::read_entry(&dir, id)?;
        Ok(dir.join(PDF))
    }

    pub(crate) fn prepare_draft(&self) -> Result<DraftFile, RpcError> {
        let (dir, _, number) = reserve_directory(&self.drafts, "").map_err(library_io)?;
        let path = dir.join(format!("未命名-{number}.pdf"));
        Ok(DraftFile { path, kept: false })
    }

    pub(crate) fn is_draft_path(&self, file: &Path) -> bool {
        let Some(dir) = file.parent() else {
            return false;
        };
        let file_name = file.file_name().and_then(|name| name.to_str());
        dir.parent() == Some(self.drafts.as_path())
            && dir
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(valid_id)
            && file_name
                .and_then(|name| name.strip_prefix("未命名-"))
                .and_then(|name| name.strip_suffix(".pdf"))
                .is_some_and(|number| number.parse::<u64>().is_ok())
    }

    pub(crate) fn protects(&self, path: &Path) -> bool {
        let real = fs::canonicalize(path).or_else(|_| {
            let parent = path.parent().ok_or(io::ErrorKind::NotFound)?;
            fs::canonicalize(parent)
        });
        real.is_ok_and(|path| {
            [&self.library, &self.drafts]
                .into_iter()
                .any(|root| fs::canonicalize(root).is_ok_and(|root| path.starts_with(root)))
        })
    }

    pub(crate) fn discard_draft(&self, path: &Path) {
        if self.is_draft_path(path)
            && let Some(dir) = path.parent()
            && fs::symlink_metadata(dir)
                .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        {
            let _ = fs::remove_file(path);
            let _ = fs::remove_dir(dir);
        }
    }

    fn read_entry(dir: &Path, id: &str) -> Result<TemplateEntry, RpcError> {
        let metadata = fs::symlink_metadata(dir).map_err(library_io)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(invalid("模板目录不合法"));
        }
        let mut bytes = Vec::new();
        File::open(dir.join(ENTRY))
            .map_err(library_io)?
            .take(MAX_ENTRY_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(library_io)?;
        let item: TemplateEntry =
            serde_json::from_slice(&bytes).map_err(|_| invalid("模板目录信息已损坏"))?;
        if bytes.len() as u64 > MAX_ENTRY_BYTES
            || item.id != id
            || !fs::symlink_metadata(dir.join(PDF)).is_ok_and(|meta| meta.is_file())
        {
            return Err(invalid("模板文件已移动或损坏"));
        }
        Ok(item)
    }
}

pub(crate) struct PendingTemplate {
    dir: PathBuf,
    target: PathBuf,
    id: String,
    name: String,
    category: String,
}

impl PendingTemplate {
    pub(crate) fn path(&self) -> PathBuf {
        self.dir.join(PDF)
    }

    pub(crate) fn save(self, preview: TemplatePreview) -> Result<TemplateEntry, RpcError> {
        let entry = TemplateEntry {
            id: self.id.clone(),
            name: self.name.clone(),
            category: self.category.clone(),
            preview,
        };
        let bytes = serde_json::to_vec(&entry).map_err(|_| invalid("模板目录信息写入失败"))?;
        fs::write(self.dir.join(ENTRY), bytes).map_err(library_io)?;
        fs::rename(&self.dir, &self.target).map_err(library_io)?;
        Ok(entry)
    }
}

impl Drop for PendingTemplate {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.dir.join(PDF));
        let _ = fs::remove_file(self.dir.join(ENTRY));
        let _ = fs::remove_dir(&self.dir);
    }
}

pub(crate) struct DraftFile {
    pub path: PathBuf,
    kept: bool,
}

impl DraftFile {
    pub(crate) fn keep(mut self) {
        self.kept = true;
    }
}

impl Drop for DraftFile {
    fn drop(&mut self) {
        if !self.kept {
            let _ = fs::remove_file(&self.path);
            if let Some(dir) = self.path.parent() {
                let _ = fs::remove_dir(dir);
            }
        }
    }
}

fn valid_id(id: &str) -> bool {
    let mut parts = id.split('-');
    (0..3).all(|_| {
        parts.next().is_some_and(|part| {
            !part.is_empty() && part.len() <= 32 && part.bytes().all(|ch| ch.is_ascii_hexdigit())
        })
    }) && parts.next().is_none()
}

fn reserve_directory(parent: &Path, prefix: &str) -> io::Result<(PathBuf, String, u64)> {
    fs::create_dir_all(parent)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    loop {
        let number = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let id = format!("{now:x}-{:x}-{number:x}", std::process::id());
        let path = parent.join(format!("{prefix}{id}"));
        match fs::create_dir(&path) {
            Ok(()) => return Ok((path, id, number)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

fn template_text(text: &str, limit: usize) -> Result<String, RpcError> {
    let text = text.trim();
    if text.chars().count() > limit || text.chars().any(char::is_control) {
        return Err(invalid("模板名称或分类太长，或含有换行等控制字符"));
    }
    Ok(text.to_owned())
}

fn invalid(message: &str) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message.to_owned())
}

pub(crate) fn library_io(error: io::Error) -> RpcError {
    let message = match error.kind() {
        io::ErrorKind::NotFound => "找不到模板或草稿文件",
        io::ErrorKind::PermissionDenied => "没有权限访问本机模板库或草稿目录",
        _ => "无法读写本机模板库或草稿文件",
    };
    RpcError::new(ErrorCode::WriteFailed, message.to_owned())
}
