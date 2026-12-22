//! 本机模板及从模板新建的草稿。模板 PDF 和目录信息一起提交，草稿有自己的文件。

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use std::future::Future;

use magpdf_ipc::messages::{BuiltinTemplate, ErrorCode, RpcError, TemplatePreview};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::OnceCell;

const PDF: &str = "template.pdf";
const ENTRY: &str = "entry.json";
const MAX_ENTRY_BYTES: u64 = 256 * 1024;
/// 批量生成、拆分的任务从这份快照读文档，和做出来的草稿放在同一个目录（[`crate::batch_job`]）。
pub(crate) const JOB_SOURCE: &str = "source.pdf";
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
    /// 也不算。
    #[serde(default, skip_deserializing)]
    builtin: bool,
    #[serde(flatten)]
    preview: TemplatePreview,
}

impl TemplateEntry {
    /// 引擎列出的内置模板：编号前加 [`BUILTIN_PREFIX`]。
    fn from_builtin(template: BuiltinTemplate) -> Self {
        Self {
            id: format!("{BUILTIN_PREFIX}{}", template.id),
            name: template.name,
            category: template.category,
            builtin: true,
            preview: template.preview,
        }
    }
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

    pub(crate) fn prepare_draft(&self) -> Result<DraftFile, RpcError> {
        let (dir, _, number) = reserve_directory(&self.drafts, "").map_err(library_io)?;
        let path = dir.join(format!("未命名-{number}.pdf"));
        Ok(DraftFile { path, kept: false })
    }

    /// 清掉批量生成、拆分上次没清走的快照（做到一半程序被结束、断电时留下的；有密码的文档，快照里是没加密的内容）。
    /// 只清放了一天以上的：同时开着的另一个 MagPDF 正在用的不动。同一个目录里的草稿不动。启动时调一次。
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
            let source = entry.path().join(JOB_SOURCE);
            let stale = fs::symlink_metadata(&source)
                .ok()
                .filter(fs::Metadata::is_file)
                .and_then(|meta| meta.modified().ok())
                .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                .is_some_and(|elapsed| elapsed >= age);
            if stale {
                let _ = fs::remove_file(source);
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
            builtin: false,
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
        // 不是这里建的目录，不碰
        let foreign = library.drafts.join("用户自己的");
        fs::create_dir_all(&foreign).unwrap();
        fs::write(foreign.join(JOB_SOURCE), b"%PDF").unwrap();

        library.sweep_job_sources();
        assert!(sources.iter().all(|source| source.exists()), "新的不能清");

        library.sweep_job_sources_older_than(Duration::ZERO);
        assert!(sources.iter().all(|source| !source.exists()));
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
                "builtin": true,
                "pageCount": 2, "pageWidth": 283.5, "pageHeight": 283.5,
                "thumbnail": "iVBORw0KGgo=",
                "overlay": false,
            })
        );
        let user = TemplateEntry {
            id: "1a-2b-3c".to_owned(),
            name: "我的模板".to_owned(),
            category: "未分类".to_owned(),
            builtin: false,
            preview: TemplatePreview {
                page_count: 1,
                page_width: 100.0,
                page_height: 150.0,
                thumbnail: None,
                overlay: false,
            },
        };
        assert_eq!(serde_json::to_value(&user).unwrap()["builtin"], false);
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
