//! 本机模板（“我的模板”）及从模板新建的草稿。模板 PDF 和目录信息一起提交，草稿有自己的文件。改目录信息先写临时
//! 文件、落盘再改名，删模板先把目录改名再删：断在中间时要么是老的要么是新的，列表照样读得出来。

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use std::future::Future;

use magpdf_ipc::messages::{BuiltinTemplate, ErrorCode, RpcError, TemplatePreview};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::OnceCell;

use crate::shared_templates::UNCATEGORIZED;
use crate::template_cache::Preview;
use crate::template_docs::{nested, path_key};

/// 名称最长几个字。
pub(crate) const MAX_NAME_CHARS: usize = 100;
/// 分类最长几个字。
const MAX_CATEGORY_CHARS: usize = 60;

const PDF: &str = "template.pdf";
const ENTRY: &str = "entry.json";
const MAX_ENTRY_BYTES: u64 = 256 * 1024;
/// 批量生成、拆分的任务从这份快照读文档，和做出来的草稿放在同一个目录（[`crate::batch_job`]）。
pub(crate) const JOB_SOURCE: &str = "source.pdf";
/// 按表格批量生成时，要生成的行（客户表格里的内容）放在模板快照旁边的这个文件里。
pub(crate) const JOB_DATA: &str = "rows.json";
/// 拼版结果草稿的文件名结尾：前面是原文档名（[`TemplateLibrary::prepare_imposed_draft`]）。
const IMPOSED_SUFFIX: &str = "-拼版.pdf";
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// 内置模板在模板列表里的编号前缀：`builtin:` 加内置模板自己的编号（`assets/templates/labels/` 下的文件名）。
/// 用户模板的编号只有十六进制数字和连字符（[`valid_id`]），不会和它撞。
pub(crate) const BUILTIN_PREFIX: &str = "builtin:";

#[derive(Clone)]
pub(crate) struct TemplateLibrary {
    library: PathBuf,
    drafts: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemplateEntry {
    id: String,
    name: String,
    category: String,
    /// 内置模板（随程序带的，由引擎现做，不在模板库里）。从 `entry.json` 读出来的一律是用户模板，文件里写了
    /// 也不算。下面几项同样是现算的，不从 `entry.json` 读，也不写进去。
    #[serde(default, skip_deserializing)]
    builtin: bool,
    /// 在哪个共享文件夹里（文件夹编号）；我的模板、内置的是 `None`。
    #[serde(default, skip_deserializing)]
    folder: Option<String>,
    /// 共享模板的页数、尺寸、缩略图还没读过（`template_preview` 补上）。
    #[serde(default, skip_deserializing)]
    pending: bool,
    /// 这份 PDF 当不了模板的原因，可以直接给用户看。
    #[serde(default, skip_deserializing)]
    problem: Option<String>,
    /// 有打开密码：看不到页数和缩略图，新建时会问密码。
    #[serde(default, skip_deserializing)]
    locked: bool,
    #[serde(flatten)]
    preview: TemplatePreview,
}

impl TemplateEntry {
    /// 引擎列出的内置模板：编号前加 [`BUILTIN_PREFIX`]。
    fn from_builtin(template: BuiltinTemplate) -> Self {
        Self {
            builtin: true,
            ..Self::mine(
                format!("{BUILTIN_PREFIX}{}", template.id),
                template.name,
                template.category,
                template.preview,
            )
        }
    }

    fn mine(id: String, name: String, category: String, preview: TemplatePreview) -> Self {
        Self {
            id,
            name,
            category,
            builtin: false,
            folder: None,
            pending: false,
            problem: None,
            locked: false,
            preview,
        }
    }

    /// 共享文件夹里的一份。`preview` 是 `None` 时还没读过（`pending`）。
    pub(crate) fn shared(
        id: String,
        name: String,
        category: String,
        folder: String,
        preview: Option<Preview>,
    ) -> Self {
        let nothing = TemplatePreview {
            page_count: 0,
            page_width: 0.0,
            page_height: 0.0,
            thumbnail: None,
            overlay: false,
        };
        let (preview, pending, problem, locked) = match preview {
            None => (nothing, true, None, false),
            Some(Preview::Ready(preview)) => (preview, false, None, false),
            Some(Preview::Locked) => (nothing, false, None, true),
            Some(Preview::Problem(problem)) => (nothing, false, Some(problem), false),
        };
        Self {
            folder: Some(folder),
            pending,
            problem,
            locked,
            ..Self::mine(id, name, category, preview)
        }
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn name(&self) -> &str {
        &self.name
    }
}

/// 同一分类里同名（都不分大小写）的模板；`except` 是正在改的那一份的编号。
pub(crate) fn same_name<'a>(
    entries: &'a [TemplateEntry],
    category: &str,
    name: &str,
    except: Option<&str>,
) -> Option<&'a TemplateEntry> {
    let category = category.to_lowercase();
    let name = name.to_lowercase();
    entries.iter().find(|entry| {
        entry.category.to_lowercase() == category
            && entry.name.to_lowercase() == name
            && Some(entry.id.as_str()) != except
    })
}

/// 导入时用的名称：同一分类里已经有了就叫“名称 (2)”“名称 (3)”……，长度照样不超过 [`MAX_NAME_CHARS`]。
pub(crate) fn free_name(entries: &[TemplateEntry], category: &str, name: &str) -> String {
    if same_name(entries, category, name, None).is_none() {
        return name.to_owned();
    }
    (2_u32..)
        .map(|number| {
            let suffix = format!(" ({number})");
            let base: String = name
                .chars()
                .take(MAX_NAME_CHARS - suffix.chars().count())
                .collect();
            format!("{}{suffix}", base.trim_end())
        })
        .find(|candidate| same_name(entries, category, candidate, None).is_none())
        .unwrap_or_else(|| name.to_owned())
}

/// 导入时从文件名起名称：控制字符去掉，头尾空格去掉，超过 [`MAX_NAME_CHARS`] 的截短；什么都不剩就叫“模板”。
pub(crate) fn name_from_file(file: &Path) -> String {
    let stem = file
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = stem.chars().filter(|c| !c.is_control()).collect();
    let cut: String = cleaned.trim().chars().take(MAX_NAME_CHARS).collect();
    let cut = cut.trim_end();
    if cut.is_empty() {
        "模板".to_owned()
    } else {
        cut.to_owned()
    }
}

/// 名称、分类：去掉头尾空格；名称不能空、不超过 100 字，分类不超过 60 字、空的算“未分类”，都不能有控制字符。
pub(crate) fn checked_names(name: &str, category: &str) -> Result<(String, String), RpcError> {
    let name = template_text(name, MAX_NAME_CHARS)?;
    if name.is_empty() {
        return Err(invalid("请填写模板名称"));
    }
    let category = template_text(category, MAX_CATEGORY_CHARS)?;
    let category = if category.is_empty() {
        UNCATEGORIZED.to_owned()
    } else {
        category
    };
    Ok((name, category))
}

/// `entry.json` 的内容，格式和以前一样。
fn entry_json(
    id: &str,
    name: &str,
    category: &str,
    preview: &TemplatePreview,
) -> Map<String, Value> {
    let mut entry = Map::new();
    entry.insert("id".to_owned(), id.into());
    entry.insert("name".to_owned(), name.into());
    entry.insert("category".to_owned(), category.into());
    entry.insert("builtin".to_owned(), false.into());
    insert_preview(&mut entry, preview);
    entry
}

fn insert_preview(entry: &mut Map<String, Value>, preview: &TemplatePreview) {
    if let Ok(Value::Object(fields)) = serde_json::to_value(preview) {
        entry.extend(fields);
    }
}

/// 先写临时文件、落盘，再改名换上去。
fn write_atomically(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = file.with_extension("json.tmp");
    let mut out = File::create(&tmp)?;
    out.write_all(bytes)?;
    out.sync_all()?;
    drop(out);
    fs::rename(&tmp, file)
}

/// 只拷内容、落盘：`fs::copy` 会把只读之类的属性一起带过来。
pub(crate) fn copy_contents(source: &Path, target: &Path) -> io::Result<()> {
    let mut from = File::open(source)?;
    let mut to = File::create(target)?;
    io::copy(&mut from, &mut to)?;
    to.sync_all()
}

/// 内置模板自己的编号（不带前缀）：小写字母、数字和连字符，不能是空的。
pub(crate) fn valid_builtin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
}

/// 把引擎 `template.builtins` 的答复变成模板列表里的项，顺序照引擎给的。
fn builtin_entries(answer: Value) -> Result<Vec<TemplateEntry>, RpcError> {
    let templates: Vec<BuiltinTemplate> = serde_json::from_value(answer)
        .map_err(|_| RpcError::new(ErrorCode::Internal, "内置模板列表看不懂"))?;
    Ok(templates
        .into_iter()
        .filter(|template| valid_builtin_id(&template.id))
        .map(TemplateEntry::from_builtin)
        .collect())
}

/// 内置模板的列表。内容是编进引擎里的，引擎重启也不会变，所以向引擎问到一次之后就记下来；问不到（引擎没起来、
/// 正在重启）或者答复看不懂时，这一次没有内置模板，也不报错，下次再问。
#[derive(Default)]
pub(crate) struct BuiltinCache {
    known: OnceCell<Vec<TemplateEntry>>,
}

impl BuiltinCache {
    /// 记着的列表；还没有就调 `ask` 向引擎问，问到了记下来。
    pub(crate) async fn entries<F>(&self, ask: impl FnOnce() -> F) -> Vec<TemplateEntry>
    where
        F: Future<Output = Result<Value, RpcError>>,
    {
        let known = self
            .known
            .get_or_try_init(|| async { builtin_entries(ask().await?) })
            .await;
        match known {
            Ok(entries) => entries.clone(),
            Err(error) => {
                tracing::warn!("读取内置模板失败：{}", error.message);
                Vec::new()
            }
        }
    }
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
        let (name, category) = checked_names(name, category)?;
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
        if id.starts_with(BUILTIN_PREFIX) {
            return Err(invalid("内置模板由引擎新建，没有模板文件"));
        }
        if !valid_id(id) {
            return Err(invalid("模板编号不合法"));
        }
        let dir = self.library.join(id);
        Self::read_entry(&dir, id)?;
        Ok(dir.join(PDF))
    }

    /// 编号是 `id` 的我的模板。
    pub(crate) fn entry(&self, id: &str) -> Result<TemplateEntry, RpcError> {
        self.template_path(id)?;
        Self::read_entry(&self.library.join(id), id)
    }

    /// 改名称、分类（名称、分类先过 [`checked_names`]）。
    pub(crate) fn rename(
        &self,
        id: &str,
        name: &str,
        category: &str,
    ) -> Result<TemplateEntry, RpcError> {
        self.rewrite(id, |entry| {
            entry.insert("name".to_owned(), name.into());
            entry.insert("category".to_owned(), category.into());
        })
    }

    /// 模板的内容换过了：页数、尺寸、缩略图、套打标记照新的记。
    pub(crate) fn set_preview(
        &self,
        id: &str,
        preview: &TemplatePreview,
    ) -> Result<TemplateEntry, RpcError> {
        self.rewrite(id, |entry| insert_preview(entry, preview))
    }

    /// 读出 `entry.json`，改了再原子地写回去；不认识的键原样留着。
    fn rewrite(
        &self,
        id: &str,
        change: impl FnOnce(&mut Map<String, Value>),
    ) -> Result<TemplateEntry, RpcError> {
        self.template_path(id)?;
        let dir = self.library.join(id);
        let bytes = fs::read(dir.join(ENTRY)).map_err(library_io)?;
        let mut entry: Map<String, Value> =
            serde_json::from_slice(&bytes).map_err(|_| invalid("模板目录信息已损坏"))?;
        change(&mut entry);
        let bytes = serde_json::to_vec(&entry).map_err(|_| invalid("模板目录信息写入失败"))?;
        write_atomically(&dir.join(ENTRY), &bytes).map_err(library_io)?;
        Self::read_entry(&dir, id)
    }

    /// 删掉一个模板。先把目录改名（列表里立刻就没有了），再删；删到一半断了的下次启动时清掉。
    pub(crate) fn remove(&self, id: &str) -> Result<(), RpcError> {
        self.template_path(id)?;
        let doomed = self.library.join(format!(".removing-{id}"));
        fs::rename(self.library.join(id), &doomed).map_err(library_io)?;
        if let Err(error) = fs::remove_dir_all(&doomed) {
            tracing::warn!("删掉的模板没清干净，下次启动时再清：{error}");
        }
        Ok(())
    }

    /// `path` 是不是我的模板的文件（`<模板库>/<编号>/template.pdf`），是的话返回编号和名称（读不到名称就用“模板”）。
    /// 认的时候只比路径；名称从 `entry.json` 读，就在本机。
    pub(crate) fn template_at(&self, path: &Path) -> Option<(String, String)> {
        let key = path_key(path);
        let id = key
            .strip_prefix(&path_key(&self.library))?
            .strip_prefix('\\')?
            .strip_suffix(PDF)?
            .strip_suffix('\\')?;
        if !valid_id(id) {
            return None;
        }
        let name = Self::read_entry(&self.library.join(id), id)
            .map_or_else(|_| "模板".to_owned(), |entry| entry.name);
        Some((id.to_owned(), name))
    }

    /// `folder` 在模板库、草稿目录里，或者包着它们：这样的文件夹不能当共享文件夹。
    pub(crate) fn overlaps(&self, folder: &Path) -> bool {
        nested(folder, &self.library) || nested(folder, &self.drafts)
    }

    /// 清掉存模板、导入做到一半留下的 `.saving-*`（只清放了一天以上的：同时开着的另一个 MagPDF 可能正在用）和删到
    /// 一半的 `.removing-*`。只认自己起的名字。启动时调一次。
    pub(crate) fn sweep_pending(&self) {
        self.sweep_pending_older_than(Duration::from_secs(24 * 60 * 60));
    }

    fn sweep_pending_older_than(&self, age: Duration) {
        let Ok(entries) = fs::read_dir(&self.library) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let ours = |prefix: &str| name.strip_prefix(prefix).is_some_and(valid_id);
            let stale = || {
                entry
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_some_and(|elapsed| elapsed >= age)
            };
            if ours(".removing-") || (ours(".saving-") && stale()) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    pub(crate) fn prepare_draft(&self) -> Result<DraftFile, RpcError> {
        let (dir, _, number) = reserve_directory(&self.drafts, "").map_err(library_io)?;
        let path = dir.join(format!("未命名-{number}.pdf"));
        Ok(DraftFile { path, kept: false })
    }

    /// 同 [`Self::prepare_draft`]，拼版的结果用：草稿叫“原名-拼版.pdf”。`stem` 是原文档名（去掉扩展名、收拾过的，见
    /// [`crate::save_location::document_stem`]）。
    pub(crate) fn prepare_imposed_draft(&self, stem: &str) -> Result<DraftFile, RpcError> {
        let (dir, _, _) = reserve_directory(&self.drafts, "").map_err(library_io)?;
        let path = dir.join(format!("{stem}{IMPOSED_SUFFIX}"));
        Ok(DraftFile { path, kept: false })
    }

    /// 清掉批量生成、拆分上次没清走的快照和按表格批量生成要生成的行（做到一半程序被结束、断电时留下的；有密码的
    /// 文档，快照里是没加密的内容）。只清放了一天以上的：同时开着的另一个 MagPDF 正在用的不动。同一个目录里的
    /// 草稿不动。启动时调一次。
    pub(crate) fn sweep_job_sources(&self) {
        self.sweep_job_sources_older_than(Duration::from_secs(24 * 60 * 60));
    }

    fn sweep_job_sources_older_than(&self, age: Duration) {
        let Ok(entries) = fs::read_dir(&self.drafts) else {
            return;
        };
        for entry in entries.flatten() {
            let ours = entry.file_name().to_str().is_some_and(valid_id)
                && entry.file_type().is_ok_and(|kind| kind.is_dir());
            if !ours {
                continue;
            }
            let mut removed = false;
            for name in [JOB_SOURCE, JOB_DATA] {
                let file = entry.path().join(name);
                let stale = fs::symlink_metadata(&file)
                    .ok()
                    .filter(fs::Metadata::is_file)
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                    .is_some_and(|elapsed| elapsed >= age);
                if stale {
                    removed |= fs::remove_file(file).is_ok();
                }
            }
            if removed {
                // 还有草稿时目录不是空的，删不掉，正好留着
                let _ = fs::remove_dir(entry.path());
            }
        }
    }

    pub(crate) fn is_draft_path(&self, file: &Path) -> bool {
        let Some(dir) = file.parent() else {
            return false;
        };
        let file_name = file.file_name().and_then(|name| name.to_str());
        let ours = |name: &str| {
            let untitled = name
                .strip_prefix("未命名-")
                .and_then(|name| name.strip_suffix(".pdf"))
                .is_some_and(|number| number.parse::<u64>().is_ok());
            let imposed = name
                .strip_suffix(IMPOSED_SUFFIX)
                .is_some_and(|stem| !stem.is_empty());
            untitled || imposed
        };
        dir.parent() == Some(self.drafts.as_path())
            && dir
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(valid_id)
            && file_name.is_some_and(ours)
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
        let entry = entry_json(&self.id, &self.name, &self.category, &preview);
        let bytes = serde_json::to_vec(&entry).map_err(|_| invalid("模板目录信息写入失败"))?;
        write_atomically(&self.dir.join(ENTRY), &bytes).map_err(library_io)?;
        fs::rename(&self.dir, &self.target).map_err(library_io)?;
        Ok(TemplateEntry::mine(
            self.id.clone(),
            self.name.clone(),
            self.category.clone(),
            preview,
        ))
    }
}

impl Drop for PendingTemplate {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.dir.join(PDF));
        let _ = fs::remove_file(self.dir.join(ENTRY));
        let _ = fs::remove_file(self.dir.join(ENTRY).with_extension("json.tmp"));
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 引擎 `template.builtins` 答复里的一项（页面尺寸用 f32 里存得精确的数，转成 JSON 之后和这里写的一样）。
    fn builtin_json(id: &str, name: &str, pages: u32) -> Value {
        json!({
            "id": id, "name": name, "category": "标签",
            "pageCount": pages, "pageWidth": 283.5, "pageHeight": 283.5,
            "thumbnail": "iVBORw0KGgo=",
        })
    }

    fn answer() -> Value {
        json!([
            builtin_json("carton-mark", "箱唛（主唛、侧唛）", 2),
            builtin_json("warehouse-receipt", "进仓标签", 1),
        ])
    }

    #[test]
    fn user_template_ids_never_look_like_builtin_ones() {
        // 用户模板的编号是三段十六进制数字，没有冒号，也不是 `builtin:` 开头
        let root = std::env::temp_dir().join(format!("magpdf-tpl-id-test-{}", std::process::id()));
        let (_, id, _) = reserve_directory(&root, "").expect("能建目录");
        assert!(valid_id(&id), "{id}");
        assert!(!id.starts_with(BUILTIN_PREFIX));
        let _ = fs::remove_dir_all(&root);
        for builtin in [
            "builtin:carton-mark",
            "builtin:warehouse-receipt",
            "builtin:air-cargo",
            "builtin:sorting",
            "builtin:",
        ] {
            assert!(!valid_id(builtin), "{builtin}");
        }
    }

    #[test]
    fn leftover_job_sources_are_swept_but_drafts_stay() {
        let root = std::env::temp_dir().join(format!("magpdf-tpl-sweep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let library = TemplateLibrary::new(&root.join("roaming"), &root.join("local"));
        library.sweep_job_sources(); // 目录还没有时什么也不做

        let mut interrupted = library.prepare_draft().unwrap();
        interrupted.kept = true;
        let mut with_draft = library.prepare_draft().unwrap();
        with_draft.kept = true;
        fs::write(&with_draft.path, b"%PDF").unwrap();
        let sources = [&interrupted, &with_draft].map(|draft| {
            let source = draft.path.with_file_name(JOB_SOURCE);
            fs::write(&source, b"%PDF").unwrap();
            source
        });
        // 按表格批量生成要生成的行也清
        let rows = interrupted.path.with_file_name(JOB_DATA);
        fs::write(&rows, b"{}").unwrap();
        // 不是这里建的目录，不碰
        let foreign = library.drafts.join("用户自己的");
        fs::create_dir_all(&foreign).unwrap();
        fs::write(foreign.join(JOB_SOURCE), b"%PDF").unwrap();

        library.sweep_job_sources();
        assert!(sources.iter().all(|source| source.exists()), "新的不能清");
        assert!(rows.exists());

        library.sweep_job_sources_older_than(Duration::ZERO);
        assert!(sources.iter().all(|source| !source.exists()));
        assert!(!rows.exists());
        assert!(!interrupted.path.parent().unwrap().exists());
        assert!(with_draft.path.exists(), "同一个目录里的草稿不动");
        assert!(foreign.join(JOB_SOURCE).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn builtin_entries_keep_the_engines_order_and_get_a_prefix() {
        let entries = builtin_entries(answer()).unwrap();
        let ids: Vec<&str> = entries.iter().map(|entry| entry.id.as_str()).collect();
        assert_eq!(ids, ["builtin:carton-mark", "builtin:warehouse-receipt"]);
        assert!(entries.iter().all(|entry| entry.builtin));
        assert_eq!(entries[0].name, "箱唛（主唛、侧唛）");
        assert_eq!(entries[0].category, "标签");
        assert_eq!(entries[0].preview.page_count, 2);
    }

    #[test]
    fn the_webview_gets_builtin_true_and_camel_case_for_every_entry() {
        let builtin = builtin_entries(answer()).unwrap();
        let shown = serde_json::to_value(&builtin[0]).unwrap();
        assert_eq!(
            shown,
            json!({
                "id": "builtin:carton-mark", "name": "箱唛（主唛、侧唛）", "category": "标签",
                "builtin": true, "folder": null, "pending": false, "problem": null, "locked": false,
                "pageCount": 2, "pageWidth": 283.5, "pageHeight": 283.5,
                "thumbnail": "iVBORw0KGgo=",
                "overlay": false,
            })
        );
        let user = TemplateEntry::mine(
            "1a-2b-3c".to_owned(),
            "我的模板".to_owned(),
            "未分类".to_owned(),
            page_one(),
        );
        assert_eq!(serde_json::to_value(&user).unwrap()["builtin"], false);
        let shared = TemplateEntry::shared(
            "shared:00".to_owned(),
            "提单".to_owned(),
            "未分类".to_owned(),
            "shared-00".to_owned(),
            None,
        );
        let shown = serde_json::to_value(&shared).unwrap();
        assert_eq!(
            (
                &shown["folder"],
                &shown["pending"],
                &shown["pageCount"],
                &shown["thumbnail"]
            ),
            (&json!("shared-00"), &json!(true), &json!(0), &json!(null))
        );
        let broken = TemplateEntry::shared(
            "shared:00".to_owned(),
            "坏的".to_owned(),
            "未分类".to_owned(),
            "shared-00".to_owned(),
            Some(Preview::Problem("文件损坏".to_owned())),
        );
        let shown = serde_json::to_value(&broken).unwrap();
        assert_eq!(
            (&shown["problem"], &shown["pending"], &shown["locked"]),
            (&json!("文件损坏"), &json!(false), &json!(false))
        );
    }

    fn page_one() -> TemplatePreview {
        TemplatePreview {
            page_count: 1,
            page_width: 100.0,
            page_height: 150.0,
            thumbnail: None,
            overlay: false,
        }
    }

    fn scratch(name: &str) -> (PathBuf, TemplateLibrary) {
        let root = std::env::temp_dir().join(format!("magpdf-tpl-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let library = TemplateLibrary::new(&root.join("roaming"), &root.join("local"));
        (root, library)
    }

    fn stored(library: &TemplateLibrary, name: &str, category: &str) -> TemplateEntry {
        let pending = library.prepare_template(name, category).unwrap();
        fs::write(pending.path(), b"%PDF").unwrap();
        pending.save(page_one()).unwrap()
    }

    #[test]
    fn entry_files_keep_the_old_format_and_unknown_keys() {
        let (root, library) = scratch("entry");
        let entry = stored(&library, " 箱唛 ", "");
        assert_eq!((entry.name(), entry.category.as_str()), ("箱唛", "未分类"));
        let file = library.library.join(entry.id()).join(ENTRY);
        let written: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            written,
            json!({
                "id": entry.id(), "name": "箱唛", "category": "未分类", "builtin": false,
                "pageCount": 1, "pageWidth": 100.0, "pageHeight": 150.0, "thumbnail": null,
                "overlay": false,
            })
        );
        // 以后的版本写的键，改名、换内容时原样留着
        let mut written = written;
        written["note"] = json!("保留");
        fs::write(&file, serde_json::to_vec(&written).unwrap()).unwrap();
        let renamed = library.rename(entry.id(), "提单", "出口").unwrap();
        assert_eq!(
            (renamed.name(), renamed.category.as_str()),
            ("提单", "出口")
        );
        let changed = library
            .set_preview(
                entry.id(),
                &TemplatePreview {
                    page_count: 3,
                    overlay: true,
                    ..page_one()
                },
            )
            .unwrap();
        assert_eq!(
            (changed.preview.page_count, changed.preview.overlay),
            (3, true)
        );
        let written: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            (&written["name"], &written["note"], &written["pageCount"]),
            (&json!("提单"), &json!("保留"), &json!(3))
        );
        // 写到一半留下的临时文件不影响列表
        fs::write(file.with_extension("json.tmp"), b"{half").unwrap();
        assert_eq!(library.list().unwrap().len(), 1);

        let (id, name) = library
            .template_at(&library.library.join(entry.id()).join("TEMPLATE.PDF"))
            .unwrap();
        assert_eq!((id.as_str(), name.as_str()), (entry.id(), "提单"));
        let slashed = format!(
            "{}/{}/template.pdf",
            library.library.to_string_lossy().to_uppercase(),
            entry.id()
        );
        assert!(
            library.template_at(Path::new(&slashed)).is_some(),
            "{slashed}"
        );
        for elsewhere in [
            library.library.join(entry.id()).join("别的.pdf"),
            library.library.join("template.pdf"),
            library.library.join("abc").join("template.pdf"),
            root.join("template.pdf"),
        ] {
            assert_eq!(
                library.template_at(&elsewhere),
                None,
                "{}",
                elsewhere.display()
            );
        }

        library.remove(entry.id()).unwrap();
        assert!(library.list().unwrap().is_empty());
        assert!(library.entry(entry.id()).is_err());
        assert!(library.remove("builtin:sorting").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn names_are_checked_and_imports_get_a_free_one() {
        let (root, library) = scratch("names");
        stored(&library, "提单", "未分类");
        stored(&library, "提单 (2)", "未分类");
        stored(&library, "Box", "标签");
        let entries = library.list().unwrap();
        assert!(same_name(&entries, "标签", "BOX", None).is_some());
        assert!(same_name(&entries, "未分类", "box", None).is_none());
        let own = same_name(&entries, "标签", "box", None)
            .unwrap()
            .id()
            .to_owned();
        assert!(same_name(&entries, "标签", "box", Some(&own)).is_none());
        assert_eq!(free_name(&entries, "未分类", "提单"), "提单 (3)");
        assert_eq!(free_name(&entries, "未分类", "箱唛"), "箱唛");
        let long = "长".repeat(100);
        stored(&library, &long, "未分类");
        let free = free_name(&library.list().unwrap(), "未分类", &long);
        assert_eq!(free.chars().count(), 100);
        assert!(free.ends_with(" (2)"), "{free}");
        for (file, name) in [
            (r"D:\a\箱唛 .pdf", "箱唛"),
            (r"D:\a\.pdf", ".pdf"),
            (r"D:\a\   .pdf", "模板"),
        ] {
            assert_eq!(name_from_file(Path::new(file)), name, "{file}");
        }
        assert!(checked_names("  ", "x").is_err());
        assert!(checked_names("a\nb", "").is_err());
        assert!(checked_names(&"长".repeat(101), "").is_err());
        assert!(checked_names("a", &"长".repeat(61)).is_err());
        assert_eq!(
            checked_names(" a/b:c ", " ").unwrap(),
            ("a/b:c".to_owned(), "未分类".to_owned())
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn half_finished_and_half_removed_templates_are_swept() {
        let (root, library) = scratch("sweep-pending");
        library.sweep_pending();
        let kept = stored(&library, "留着", "");
        let saving = library.prepare_template("一半", "").unwrap();
        fs::write(saving.path(), b"%PDF").unwrap();
        let saving_dir = saving.dir.clone();
        // 进程被结束时不会清理
        std::mem::forget(saving);
        let removing = library.library.join(".removing-1-2-3");
        fs::create_dir_all(&removing).unwrap();
        let foreign = library.library.join(".saving-别人的");
        fs::create_dir_all(&foreign).unwrap();

        library.sweep_pending();
        assert!(saving_dir.exists(), "新的不能清");
        assert!(!removing.exists());
        library.sweep_pending_older_than(Duration::ZERO);
        assert!(!saving_dir.exists());
        assert!(foreign.exists(), "不是自己起的名字不碰");
        assert_eq!(library.list().unwrap().len(), 1);
        assert!(library.entry(kept.id()).is_ok());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn imposed_drafts_are_named_after_their_source_and_count_as_drafts() {
        let (root, library) = scratch("imposed");
        let draft = library.prepare_imposed_draft("出货标签.v2").unwrap();
        assert_eq!(
            draft.path.file_name().unwrap().to_str(),
            Some("出货标签.v2-拼版.pdf")
        );
        assert!(library.is_draft_path(&draft.path));
        let dir = draft.path.parent().unwrap().to_owned();
        for other in ["出货标签.pdf", "-拼版.pdf", "出货标签-拼版.png"] {
            assert!(!library.is_draft_path(&dir.join(other)), "{other}");
        }
        assert!(!library.is_draft_path(&root.join("出货标签-拼版.pdf")));
        // 没做成的连目录一起删
        drop(draft);
        assert!(!dir.exists());

        let mut kept = library.prepare_imposed_draft("出货标签").unwrap();
        kept.kept = true;
        fs::write(&kept.path, b"%PDF").unwrap();
        library.discard_draft(&kept.path);
        assert!(!kept.path.parent().unwrap().exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folders_around_the_library_or_drafts_are_refused() {
        let (root, library) = scratch("overlap");
        stored(&library, "x", "");
        for (folder, inside) in [
            (root.join("roaming"), true),
            (root.join("roaming").join("templates"), true),
            (root.join("roaming").join("templates").join("子"), true),
            (root.join("local"), true),
            (root.clone(), true),
            (root.join("roaming").join("templates-备份"), false),
            (root.join("shared"), false),
        ] {
            assert_eq!(library.overlaps(&folder), inside, "{}", folder.display());
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_entry_file_cannot_claim_to_be_builtin() {
        let file = json!({
            "id": "1a-2b-3c", "name": "冒充的", "category": "标签", "builtin": true,
            "pageCount": 1, "pageWidth": 100.0, "pageHeight": 150.0, "thumbnail": null,
        });
        let entry: TemplateEntry = serde_json::from_value(file).unwrap();
        assert!(!entry.builtin);
        // 老的 entry.json 里没有这个字段
        let old = json!({
            "id": "1a-2b-3c", "name": "旧的", "category": "标签",
            "pageCount": 1, "pageWidth": 100.0, "pageHeight": 150.0, "thumbnail": null,
        });
        assert!(
            !serde_json::from_value::<TemplateEntry>(old)
                .unwrap()
                .builtin
        );
    }

    #[test]
    fn engine_answers_with_odd_ids_or_the_wrong_shape_do_not_reach_the_list() {
        let odd = json!([
            builtin_json("carton-mark", "好的", 1),
            builtin_json("../etc", "路径", 1),
            builtin_json("", "空的", 1),
            builtin_json("Upper", "大写", 1),
        ]);
        let entries = builtin_entries(odd).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "builtin:carton-mark");
        let error = builtin_entries(json!({ "not": "a list" })).expect_err("不是数组");
        assert_eq!(error.code, ErrorCode::Internal.code());
        assert!(builtin_entries(json!([{ "id": "x" }])).is_err());
        assert!(builtin_entries(json!([])).unwrap().is_empty());
    }

    #[test]
    fn builtin_ids_are_plain_lowercase_words() {
        for good in ["carton-mark", "sorting", "air-cargo", "a1"] {
            assert!(valid_builtin_id(good), "{good}");
        }
        for bad in [
            "",
            "Carton",
            "carton mark",
            "a/b",
            "..",
            "a:b",
            "名字",
            &"a".repeat(65),
        ] {
            assert!(!valid_builtin_id(bad), "{bad}");
        }
    }

    #[test]
    fn a_builtin_id_has_no_template_file() {
        let root =
            std::env::temp_dir().join(format!("magpdf-tpl-path-test-{}", std::process::id()));
        let library = TemplateLibrary::new(&root, &root);
        let error = library
            .template_path("builtin:carton-mark")
            .expect_err("内置模板没有文件");
        assert_eq!(error.code, ErrorCode::InvalidArgument.code());
        assert!(error.message.contains("内置"), "{}", error.message);
        // 别的写法一样不行
        assert!(library.template_path("carton-mark").is_err());
        assert!(library.template_path("").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn the_engine_is_asked_once_and_the_answer_is_remembered() {
        let cache = BuiltinCache::default();
        let asked = std::sync::atomic::AtomicU32::new(0);
        for _ in 0..3 {
            let entries = cache
                .entries(|| async {
                    asked.fetch_add(1, Ordering::Relaxed);
                    Ok(answer())
                })
                .await;
            assert_eq!(entries.len(), 2);
        }
        assert_eq!(asked.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn when_the_engine_cannot_answer_there_are_no_builtins_and_it_is_asked_again() {
        let cache = BuiltinCache::default();
        let down = cache
            .entries(|| async { Err(ErrorCode::EngineRestarted.error()) })
            .await;
        assert!(down.is_empty(), "引擎答不上来时只有用户的模板");
        let garbled = cache.entries(|| async { Ok(json!("???")) }).await;
        assert!(garbled.is_empty());
        // 下次再问，问到了就记下来
        let up = cache.entries(|| async { Ok(answer()) }).await;
        assert_eq!(up.len(), 2);
        let remembered = cache
            .entries(|| async { Err(ErrorCode::EngineRestarted.error()) })
            .await;
        assert_eq!(remembered.len(), 2, "记下来之后引擎怎么样都不用再问");
    }
}
