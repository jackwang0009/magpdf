//! 模板管理（《交互设计》6.1、6.2、6.8，《用户手册》第 10 节）：存为模板、名称和分类、删除、编辑、导出、导入、共享文件夹。
//! 界面只给编号，路径一直在主进程手里；共享文件夹可能在慢的网络盘上，读写都放在 `spawn_blocking` 里。
//!
//! 改模板库和共享文件夹的几个命令一次只做一个（[`Shell::template_changes`]）：查重名和动手之间不能插进另一个。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use magpdf_ipc::messages::{
    DocExportTemplateParams, DocInfo, ErrorCode, RpcError, TemplateInspectParams, TemplatePreview,
    method,
};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{State, WebviewWindow};

use crate::app::Shell;
use crate::dropped_files::{self, Failure};
use crate::save_location::{check_location, document_stem, invalid, single_file};
use crate::shared_templates::{
    self, MAX_FOLDERS, MAX_LISTED, SharedFile, TEMPLATE_PREFIX, TemplateFolder, UNCATEGORIZED,
};
use crate::template_cache::{Preview, PreviewCache};
use crate::template_docs::{self, Stamp, TemplateDoc, path_key};
use crate::template_library::{
    self, BUILTIN_PREFIX, TemplateEntry, TemplateLibrary, checked_names, free_name, name_from_file,
    same_name,
};

/// 测试时由这几个环境变量指定文件和文件夹，不弹系统对话框。
const EXPORT_ENV: &str = "MAGPDF_TEMPLATE_EXPORT";
/// `|` 隔开的几个文件。
const IMPORT_ENV: &str = "MAGPDF_TEMPLATE_IMPORT";
const FOLDER_ENV: &str = "MAGPDF_TEMPLATE_FOLDER";

const BUILTIN_REFUSED: &str = "内置模板不能改名、删除、编辑、导出";
const IN_USE: &str = "这份模板正开着，先关掉它";
const DUPLICATE: &str = "已经有同名的模板";
/// 编辑共享模板存盘时发现打开之后别人改过。
const CHANGED: &str = "这份模板打开之后被别人改过了。请用 另存为 存到别处，或者关掉它重新打开。";
const GONE: &str = "这份模板打开之后被移走、改名或者删掉了。请用 另存为 存到别处，或者关掉它。";
const LOCKED_IMPORT: &str = "有打开密码，先打开它，再用 文件 > 存储为模板…";

/// 导入的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TemplateImport {
    pub(crate) imported: Vec<TemplateEntry>,
    pub(crate) failures: Vec<Failure>,
}

/// 一个共享文件夹里的模板。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SharedList {
    templates: Vec<TemplateEntry>,
    /// 超过 500 份，只列了前面的。
    truncated: bool,
}

/// 能改的模板编号：我的模板，或者共享文件夹里的。
enum Target {
    Mine(String),
    Shared(String),
}

fn target(id: String) -> Result<Target, RpcError> {
    if id.starts_with(BUILTIN_PREFIX) {
        Err(invalid(BUILTIN_REFUSED))
    } else if id.starts_with(TEMPLATE_PREFIX) {
        Ok(Target::Shared(id))
    } else {
        Ok(Target::Mine(id))
    }
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, RpcError> + Send + 'static,
) -> Result<T, RpcError> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| ErrorCode::Internal.error_with("处理模板时出错"))?
}

/// `template.inspect`。
async fn inspect(
    shell: &Shell,
    params: TemplateInspectParams,
) -> Result<TemplatePreview, RpcError> {
    let params = serde_json::to_value(params)
        .map_err(|_| ErrorCode::Internal.error_with("无法读取模板信息"))?;
    let value = shell
        .supervisor
        .request(method::TEMPLATE_INSPECT, params)
        .await?;
    serde_json::from_value(value).map_err(|_| ErrorCode::Internal.error_with("无法读取模板信息"))
}

/// 引擎把开着的文档按现在的样子写成模板（`doc.exportTemplate`）。
async fn export_to(shell: &Shell, doc_id: u32, path: &Path) -> Result<TemplatePreview, RpcError> {
    let request = DocExportTemplateParams {
        doc_id,
        path: path.to_string_lossy().into_owned(),
    };
    let value = shell
        .supervisor
        .request(
            method::DOC_EXPORT_TEMPLATE,
            serde_json::to_value(request)
                .map_err(|_| ErrorCode::Internal.error_with("无法保存模板"))?,
        )
        .await?;
    serde_json::from_value(value).map_err(|_| ErrorCode::Internal.error_with("无法读取模板信息"))
}

/// 编号对应的共享模板：返回它所在的文件夹和它自己。
pub(crate) async fn find_shared(
    shell: &Shell,
    id: String,
) -> Result<(PathBuf, SharedFile), RpcError> {
    let folders = shell.template_folders();
    let (folder, file) = blocking(move || shared_templates::find(&folders, &id)).await?;
    magpdf_diag::scrub::note_private_path(&file.path);
    Ok((folder, file))
}

/// 编号对应的共享文件夹。
fn shared_folder(shell: &Shell, id: &str) -> Result<PathBuf, RpcError> {
    shell
        .template_folders()
        .into_iter()
        .find(|folder| shared_templates::folder_id(folder) == id)
        .ok_or_else(|| invalid("找不到这个共享文件夹"))
}

/// 这份模板正开着时不能改名、删除、换掉。
fn ensure_closed(shell: &Shell, path: &Path) -> Result<(), RpcError> {
    if shell.is_open(path) {
        Err(invalid(IN_USE))
    } else {
        Ok(())
    }
}

fn shared_entry(folder: &Path, file: &SharedFile, preview: Option<Preview>) -> TemplateEntry {
    TemplateEntry::shared(
        shared_templates::template_id(&file.path),
        file.name.clone(),
        file.category.clone(),
        shared_templates::folder_id(folder),
        preview,
    )
}

/// 把开着的文档 `doc_id` 存成模板。`folder` 为空存进“我的模板”；那个地方同分类已经有同名的，`replace` 为真就换掉
/// （我的模板编号不变），否则报错。
#[tauri::command]
pub(crate) async fn store_template(
    shell: State<'_, Shell>,
    doc_id: u32,
    name: String,
    category: String,
    folder: Option<String>,
    replace: Option<bool>,
) -> Result<TemplateEntry, RpcError> {
    let replace = replace.unwrap_or(false);
    let (name, category) = checked_names(&name, &category)?;
    let _one = shell.template_changes.lock().await;
    match folder.filter(|folder| !folder.is_empty()) {
        Some(folder) => store_shared(&shell, doc_id, name, category, &folder, replace).await,
        None => store_mine(&shell, doc_id, name, category, replace).await,
    }
}

async fn store_mine(
    shell: &Shell,
    doc_id: u32,
    name: String,
    category: String,
    replace: bool,
) -> Result<TemplateEntry, RpcError> {
    let templates = shell.templates.clone();
    let existing = {
        let (templates, name, category) = (templates.clone(), name.clone(), category.clone());
        blocking(move || {
            let entries = templates.list()?;
            Ok(same_name(&entries, &category, &name, None).map(|entry| entry.id().to_owned()))
        })
        .await?
    };
    let Some(id) = existing else {
        let pending = templates.prepare_template(&name, &category)?;
        let preview = export_to(shell, doc_id, &pending.path()).await?;
        return blocking(move || pending.save(preview)).await;
    };
    if !replace {
        return Err(invalid(DUPLICATE));
    }
    let path = templates.template_path(&id)?;
    ensure_closed(shell, &path)?;
    // 引擎的写法本来就是原子的；写好了再改目录信息
    let preview = export_to(shell, doc_id, &path).await?;
    blocking(move || {
        templates.rename(&id, &name, &category)?;
        templates.set_preview(&id, &preview)
    })
    .await
}

async fn store_shared(
    shell: &Shell,
    doc_id: u32,
    name: String,
    category: String,
    folder: &str,
    replace: bool,
) -> Result<TemplateEntry, RpcError> {
    shared_templates::check_file_name(&name, "名称")?;
    shared_templates::check_file_name(&category, "分类")?;
    let folder = shared_folder(shell, folder)?;
    // 写到哪里：换掉的是原来那一份，新的放进分类对应的子文件夹
    let (existing, target) = {
        let (folder, name, category) = (folder.clone(), name.clone(), category.clone());
        blocking(move || {
            let files = shared_templates::list(&folder)
                .map_err(|error| shared_templates::folder_error(&folder, &error))?;
            let existing = shared_templates::duplicate(&files, &category, &name, None).cloned();
            if existing.is_some() && !replace {
                return Err(invalid(DUPLICATE));
            }
            let dir = match existing.as_ref().and_then(|file| file.path.parent()) {
                Some(dir) => dir.to_owned(),
                None => shared_templates::category_dir(&folder, &category)?,
            };
            Ok((existing, dir.join(format!("{name}.pdf"))))
        })
        .await?
    };
    magpdf_diag::scrub::note_private_path(&target);
    if let Some(existing) = &existing {
        ensure_closed(shell, &existing.path)?;
    }

    // 引擎先写到旁边 `.` 开头的临时文件（列表里不出现），写好了再换上去
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let temp = target.with_file_name(format!(
        ".magpdf-new-{}-{}.pdf",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let created = {
        let temp = temp.clone();
        blocking(move || {
            let dir = temp.parent().unwrap_or(&temp).to_owned();
            if dir.is_dir() {
                return Ok(None);
            }
            fs::create_dir(&dir).map_err(|error| shared_templates::file_error(&dir, &error))?;
            Ok(Some(dir))
        })
        .await?
    };
    let preview = export_to(shell, doc_id, &temp).await;
    let cache = shell.previews.clone();
    blocking(move || {
        let result = preview.and_then(|preview| {
            put_in_place(&temp, existing.as_ref(), &target)?;
            let stamp = Stamp::read(&target)
                .map_err(|error| shared_templates::file_error(&target, &error))?;
            let preview = Preview::Ready(preview);
            cache.put(&target, stamp, &preview);
            let category = category_of(&folder, &target);
            Ok(shared_entry(
                &folder,
                &SharedFile {
                    path: target.clone(),
                    name,
                    category,
                    stamp,
                },
                Some(preview),
            ))
        });
        if result.is_err() {
            let _ = fs::remove_file(&temp);
            // 这次新建的分类文件夹还是空的就删掉
            if let Some(created) = created {
                let _ = fs::remove_dir(created);
            }
        }
        result
    })
    .await
}

/// 临时文件换到目标上：换掉原来那一份时覆盖它（名称的大小写照这次填的改），新的不覆盖任何文件。
fn put_in_place(temp: &Path, existing: Option<&SharedFile>, target: &Path) -> Result<(), RpcError> {
    match existing {
        Some(existing) => {
            fs::rename(temp, &existing.path)
                .map_err(|error| shared_templates::file_error(&existing.path, &error))?;
            if existing.path != target {
                shared_templates::rename_no_replace(&existing.path, target)
                    .map_err(|error| shared_templates::file_error(&existing.path, &error))?;
            }
            Ok(())
        }
        None => shared_templates::rename_no_replace(temp, target)
            .map_err(|error| shared_templates::file_error(target, &error)),
    }
}

/// 文件在共享文件夹里属于哪个分类。
fn category_of(folder: &Path, file: &Path) -> String {
    file.parent()
        .filter(|dir| path_key(dir) != path_key(folder))
        .and_then(Path::file_name)
        .map_or_else(
            || UNCATEGORIZED.to_owned(),
            |name| name.to_string_lossy().into_owned(),
        )
}

/// 设置里的共享文件夹（只看设置，不碰磁盘）。
#[tauri::command]
pub(crate) fn template_folders(shell: State<'_, Shell>) -> Vec<TemplateFolder> {
    folder_list(&shell.template_folders())
}

fn folder_list(folders: &[PathBuf]) -> Vec<TemplateFolder> {
    folders
        .iter()
        .map(|folder| TemplateFolder::new(folder))
        .collect()
}

/// 弹“选择文件夹”对话框，把选的文件夹加进共享文件夹；取消返回 `null`。
#[tauri::command]
pub(crate) async fn template_folder_add(
    window: WebviewWindow,
    shell: State<'_, Shell>,
) -> Result<Option<Vec<TemplateFolder>>, RpcError> {
    if shell.template_folders().len() >= MAX_FOLDERS {
        return Err(too_many_folders());
    }
    let picked = match std::env::var_os(FOLDER_ENV).filter(|path| !path.is_empty()) {
        Some(path) => Some(PathBuf::from(path)),
        None => rfd::AsyncFileDialog::new()
            .set_title("添加共享文件夹")
            .set_parent(&window)
            .pick_folder()
            .await
            .map(|folder| folder.path().to_path_buf()),
    };
    let Some(picked) = picked else {
        return Ok(None);
    };
    let _one = shell.template_changes.lock().await;
    let folders = shell.template_folders();
    let templates = shell.templates.clone();
    let folder = {
        let folders = folders.clone();
        blocking(move || new_folder(&templates, &folders, &picked)).await?
    };
    magpdf_diag::scrub::note_private_path(&folder);
    let mut folders = folders;
    folders.push(folder);
    shell.settings.set_template_folders(&folders)?;
    shell.relabel_all();
    Ok(Some(folder_list(&folders)))
}

fn too_many_folders() -> RpcError {
    invalid(format!("最多添加 {MAX_FOLDERS} 个共享文件夹，先移除一个"))
}

/// 选的文件夹能不能当共享文件夹，返回记进设置的写法。
fn new_folder(
    templates: &TemplateLibrary,
    folders: &[PathBuf],
    picked: &Path,
) -> Result<PathBuf, RpcError> {
    let full = std::path::absolute(picked).map_err(|_| invalid("找不到这个文件夹"))?;
    // 记平常的写法：`\\?\C:\…` 这样的去掉前缀，末尾的 `\` 去掉（盘符根目录除外）
    let mut text = full
        .to_str()
        .ok_or_else(|| invalid("文件夹路径里有认不出的字符"))?
        .to_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        text = format!(r"\\{rest}");
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        text = rest.to_owned();
    }
    while text.ends_with('\\') && !text.ends_with(":\\") {
        text.pop();
    }
    let folder = PathBuf::from(text);
    if !folder.is_dir() {
        return Err(invalid("找不到这个文件夹"));
    }
    if folders
        .iter()
        .any(|known| path_key(known) == path_key(&folder))
    {
        return Err(invalid("这个文件夹已经在列表里了"));
    }
    if templates.overlaps(&folder) {
        return Err(invalid("不能用模板库、草稿目录，也不能用包着它们的文件夹"));
    }
    if let Some(other) = folders
        .iter()
        .find(|known| template_docs::nested(known, &folder))
    {
        return Err(invalid(format!(
            "它和已经添加的“{}”是一个包着另一个，只能用其中一个",
            shared_templates::folder_name(other)
        )));
    }
    if folders.len() >= MAX_FOLDERS {
        return Err(too_many_folders());
    }
    Ok(folder)
}

/// 从共享文件夹里去掉一个（只改设置，不删文件）。
#[tauri::command]
pub(crate) async fn template_folder_remove(
    shell: State<'_, Shell>,
    id: String,
) -> Result<Vec<TemplateFolder>, RpcError> {
    let _one = shell.template_changes.lock().await;
    let mut folders = shell.template_folders();
    folders.retain(|folder| shared_templates::folder_id(folder) != id);
    shell.settings.set_template_folders(&folders)?;
    shell.relabel_all();
    Ok(folder_list(&folders))
}

/// 列出一个共享文件夹里的模板：缓存里看过的带上预览，没看过的 `pending`。
#[tauri::command]
pub(crate) async fn template_shared_list(
    shell: State<'_, Shell>,
    folder: String,
) -> Result<SharedList, RpcError> {
    let folder = shared_folder(&shell, &folder)?;
    let cache = shell.previews.clone();
    blocking(move || shared_list(&cache, &folder)).await
}

fn shared_list(cache: &PreviewCache, folder: &Path) -> Result<SharedList, RpcError> {
    let mut files = shared_templates::list(folder)
        .map_err(|error| shared_templates::folder_error(folder, &error))?;
    let truncated = files.len() > MAX_LISTED;
    files.truncate(MAX_LISTED);
    let templates = files
        .iter()
        .map(|file| shared_entry(folder, file, cache.get(&file.path, file.stamp)))
        .collect();
    Ok(SharedList {
        templates,
        truncated,
    })
}

/// 读一份共享模板的页数、尺寸、缩略图（看过的用缓存）。打不开的不报错，原因写在 `problem` 里；有打开密码的
/// `locked`。
#[tauri::command]
pub(crate) async fn template_preview(
    shell: State<'_, Shell>,
    id: String,
) -> Result<TemplateEntry, RpcError> {
    if !id.starts_with(TEMPLATE_PREFIX) {
        return Err(invalid("只有共享文件夹里的模板要另外读预览"));
    }
    let (folder, file) = find_shared(&shell, id).await?;
    let cached = {
        let (cache, path, stamp) = (shell.previews.clone(), file.path.clone(), file.stamp);
        blocking(move || Ok(cache.get(&path, stamp))).await?
    };
    if let Some(preview) = cached {
        return Ok(shared_entry(&folder, &file, Some(preview)));
    }
    let (preview, keep) = look(&shell, &file.path).await?;
    if keep {
        let (cache, path, stamp) = (shell.previews.clone(), file.path.clone(), file.stamp);
        let preview = preview.clone();
        blocking(move || {
            cache.put(&path, stamp, &preview);
            Ok(())
        })
        .await?;
    }
    Ok(shared_entry(&folder, &file, Some(preview)))
}

/// 请引擎看一眼一份共享模板。第二项：结果能不能记进缓存（引擎正在重启、文件一时读不了之类的不记）。
async fn look(shell: &Shell, path: &Path) -> Result<(Preview, bool), RpcError> {
    let params = TemplateInspectParams {
        path: Some(path.to_string_lossy().into_owned()),
        doc_id: None,
    };
    let problem = |text: &str| Preview::Problem(text.to_owned());
    Ok(match inspect(shell, params).await {
        Ok(preview) if preview.page_count == 0 => (problem("文件里没有页面"), true),
        Ok(preview) => (Preview::Ready(preview), true),
        Err(error) if error.code == ErrorCode::PasswordRequired.code() => (Preview::Locked, true),
        Err(error) if error.code == ErrorCode::FileDamaged.code() => {
            (problem("文件损坏或者不是 PDF，打不开"), true)
        }
        Err(error) if error.code == ErrorCode::Unsupported.code() => {
            (problem("用了认不得的加密方式，打不开"), true)
        }
        Err(error) if error.code == ErrorCode::FileNotFound.code() => {
            return Err(RpcError::new(
                ErrorCode::FileNotFound,
                "找不到这份模板，可能被移走或者改名了",
            ));
        }
        Err(error) if error.code == ErrorCode::Internal.code() => {
            (problem("读不了这个文件，可能正被别的程序占着"), false)
        }
        Err(error) => (Preview::Problem(error.message), false),
    })
}

/// 改模板的名称、分类。共享的就是改文件名、挪子文件夹（编号跟着变），不覆盖已有的文件。
#[tauri::command]
pub(crate) async fn template_update(
    shell: State<'_, Shell>,
    id: String,
    name: String,
    category: String,
) -> Result<TemplateEntry, RpcError> {
    let old = id.clone();
    let target = target(id)?;
    let (name, category) = checked_names(&name, &category)?;
    let _one = shell.template_changes.lock().await;
    let updated = match target {
        Target::Mine(id) => {
            ensure_closed(&shell, &shell.templates.template_path(&id)?)?;
            let templates = shell.templates.clone();
            blocking(move || {
                let entries = templates.list()?;
                if same_name(&entries, &category, &name, Some(&id)).is_some() {
                    return Err(invalid(DUPLICATE));
                }
                templates.rename(&id, &name, &category)
            })
            .await
        }
        Target::Shared(id) => {
            shared_templates::check_file_name(&name, "名称")?;
            shared_templates::check_file_name(&category, "分类")?;
            let (folder, file) = find_shared(&shell, id).await?;
            ensure_closed(&shell, &file.path)?;
            let cache = shell.previews.clone();
            blocking(move || move_shared(&cache, &folder, &file, name, &category)).await
        }
    }?;
    // 共享模板改名、换分类，编号跟着变：最近用过的记录也跟着换
    shell.recent.rename_template(&old, updated.id());
    Ok(updated)
}

/// 共享模板改名、换分类。分类没变（不分大小写）就还在原来的目录里。
fn move_shared(
    cache: &PreviewCache,
    folder: &Path,
    file: &SharedFile,
    name: String,
    category: &str,
) -> Result<TemplateEntry, RpcError> {
    let files = shared_templates::list(folder)
        .map_err(|error| shared_templates::folder_error(folder, &error))?;
    if shared_templates::duplicate(&files, category, &name, Some(&file.path)).is_some() {
        return Err(invalid(DUPLICATE));
    }
    let dir = match file.path.parent() {
        Some(dir) if category.to_lowercase() == file.category.to_lowercase() => dir.to_owned(),
        _ => shared_templates::category_dir(folder, category)?,
    };
    let target = dir.join(format!("{name}.pdf"));
    magpdf_diag::scrub::note_private_path(&target);
    let mut moved = file.clone();
    moved.path = target.clone();
    moved.name = name;
    moved.category = category_of(folder, &target);
    if target != file.path {
        let created = !dir.is_dir();
        if created {
            fs::create_dir(&dir).map_err(|error| shared_templates::file_error(&dir, &error))?;
        }
        if let Err(error) = shared_templates::rename_no_replace(&file.path, &target) {
            if created {
                let _ = fs::remove_dir(&dir);
            }
            return Err(shared_templates::file_error(&file.path, &error));
        }
        cache.moved(&file.path, &target, file.stamp);
    }
    Ok(shared_entry(
        folder,
        &moved,
        cache.get(&moved.path, moved.stamp),
    ))
}

/// 删掉模板。共享的删的是文件夹里的文件。
#[tauri::command]
pub(crate) async fn template_remove(shell: State<'_, Shell>, id: String) -> Result<(), RpcError> {
    let old = id.clone();
    let target = target(id)?;
    let _one = shell.template_changes.lock().await;
    match target {
        Target::Mine(id) => {
            ensure_closed(&shell, &shell.templates.template_path(&id)?)?;
            let templates = shell.templates.clone();
            blocking(move || templates.remove(&id)).await
        }
        Target::Shared(id) => {
            let (_, file) = find_shared(&shell, id).await?;
            ensure_closed(&shell, &file.path)?;
            let cache = shell.previews.clone();
            blocking(move || {
                fs::remove_file(&file.path)
                    .map_err(|error| shared_templates::file_error(&file.path, &error))?;
                cache.remove(&file.path);
                Ok(())
            })
            .await
        }
    }?;
    shell.recent.remove_template(&old);
    Ok(())
}

/// 打开模板本身来编辑；已经开着就切过去。有打开密码的返回 `null`（界面另外收到要密码的事件）。
#[tauri::command]
pub(crate) async fn template_edit(
    shell: State<'_, Shell>,
    id: String,
) -> Result<Option<DocInfo>, RpcError> {
    let path = match target(id)? {
        Target::Mine(id) => shell.templates.template_path(&id)?,
        Target::Shared(id) => find_shared(&shell, id).await?.1.path,
    };
    Ok(shell.open(&path).await?.document())
}

/// 弹“导出模板”对话框，把模板的 PDF 拷过去，返回文件名；取消返回 `null`。不能存进模板库、草稿目录，不能盖掉正开着
/// 的文档。
#[tauri::command]
pub(crate) async fn template_export(
    window: WebviewWindow,
    shell: State<'_, Shell>,
    id: String,
) -> Result<Option<String>, RpcError> {
    let (source, name) = match target(id)? {
        Target::Mine(id) => {
            let templates = shell.templates.clone();
            blocking(move || {
                let entry = templates.entry(&id)?;
                Ok((templates.template_path(&id)?, entry.name().to_owned()))
            })
            .await?
        }
        Target::Shared(id) => {
            let (_, file) = find_shared(&shell, id).await?;
            (file.path, file.name)
        }
    };
    let chosen = match std::env::var_os(EXPORT_ENV).filter(|path| !path.is_empty()) {
        Some(path) => Some(PathBuf::from(path)),
        None => rfd::AsyncFileDialog::new()
            .set_title("导出模板")
            .add_filter("PDF 文档", &["pdf"])
            .set_file_name(format!("{}.pdf", document_stem(&format!("{name}.pdf"))))
            .set_parent(&window)
            .save_file()
            .await
            .map(|file| file.path().to_path_buf()),
    };
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let docs = shell.docs();
    let templates = shell.templates.clone();
    blocking(move || {
        let path = single_file(chosen, &["pdf"])?;
        check_location(&templates, &docs, &path, true)?;
        if path_key(&path) == path_key(&source) {
            return Err(invalid("不能导出到模板自己的文件上"));
        }
        export_file(&source, &path)
            .map_err(|error| ErrorCode::WriteFailed.error_with(format!("导出模板失败：{error}")))?;
        Ok(Some(
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
        ))
    })
    .await
}

/// 拷到旁边的临时文件、落盘，再换到目标上（“另存为”问过要不要覆盖了）。
fn export_file(source: &Path, target: &Path) -> io::Result<()> {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = target.with_file_name(format!(".{name}.{}.magpdf-tmp", std::process::id()));
    let copied =
        template_library::copy_contents(source, &temp).and_then(|()| fs::rename(&temp, target));
    if copied.is_err() {
        let _ = fs::remove_file(&temp);
    }
    copied
}

/// 弹打开对话框（可多选 PDF），导进“我的模板”；取消返回 `null`。
#[tauri::command]
pub(crate) async fn template_import(
    window: WebviewWindow,
    shell: State<'_, Shell>,
) -> Result<Option<TemplateImport>, RpcError> {
    let picked = match std::env::var_os(IMPORT_ENV).filter(|files| !files.is_empty()) {
        Some(files) => Some(
            files
                .to_string_lossy()
                .split('|')
                .filter(|file| !file.is_empty())
                .map(PathBuf::from)
                .collect(),
        ),
        None => rfd::AsyncFileDialog::new()
            .set_title("导入模板")
            .add_filter("PDF 文档", &["pdf"])
            .set_parent(&window)
            .pick_files()
            .await
            .map(|files| {
                files
                    .iter()
                    .map(|file| file.path().to_path_buf())
                    .collect::<Vec<_>>()
            }),
    };
    let Some(picked) = picked else {
        return Ok(None);
    };
    let shell: &Shell = &shell;
    let files = picked.into_iter().map(Some).collect();
    Ok(Some(
        dropped_files::import_batch(files, |file| import_file(shell, file)).await,
    ))
}

/// 把一份 PDF 导进“我的模板”：名称是文件名去掉 `.pdf`，分类“未分类”，重名了加“ (2)”。先请引擎看一眼，打不开的、有
/// 打开密码的不导。
pub(crate) async fn import_file(shell: &Shell, file: PathBuf) -> Result<TemplateEntry, RpcError> {
    magpdf_diag::scrub::note_private_path(&file);
    let _one = shell.template_changes.lock().await;
    let templates = shell.templates.clone();
    let name = name_from_file(&file);
    let pending = {
        let templates = templates.clone();
        let file = file.clone();
        blocking(move || {
            let name = free_name(&templates.list()?, UNCATEGORIZED, &name);
            let pending = templates.prepare_template(&name, UNCATEGORIZED)?;
            template_library::copy_contents(&file, &pending.path()).map_err(|error| {
                ErrorCode::WriteFailed.error_with(format!("复制到模板库失败：{error}"))
            })?;
            Ok(pending)
        })
        .await?
    };
    let params = TemplateInspectParams {
        path: Some(pending.path().to_string_lossy().into_owned()),
        doc_id: None,
    };
    let preview = inspect(shell, params).await.map_err(|error| {
        if error.code == ErrorCode::PasswordRequired.code() {
            invalid(LOCKED_IMPORT)
        } else {
            error
        }
    })?;
    if preview.page_count == 0 {
        return Err(invalid("文件里没有页面"));
    }
    blocking(move || pending.save(preview)).await
}

/// 编辑模板时存盘（界面发来的 `doc.save`）。
///
/// 怎么存由引擎决定（去掉界面给的 `mode`）：没签名的完整重写，不然模板越存越大，从它新建的每一份都跟着大。共享模板
/// 打开之后被别人改过就不盖掉。我的模板存好之后，先把模板库里记的页数、缩略图更新好，再把结果交给界面。
pub(crate) async fn save_document(
    shell: &Shell,
    doc: &DocInfo,
    mut params: Value,
) -> Result<Value, RpcError> {
    if let Some(params) = params.as_object_mut() {
        params.remove("mode");
    }
    let _one = shell.template_changes.lock().await;
    let path = PathBuf::from(&doc.path);
    let template = shell.template_doc(&path);
    if matches!(template, Some(TemplateDoc::Shared { .. })) {
        let recorded = shell.stamps.get(&path);
        let path = path.clone();
        blocking(move || check_unchanged(&path, recorded)).await?;
    }
    let mut result = shell.supervisor.request(method::DOC_SAVE, params).await?;
    match template {
        Some(TemplateDoc::Mine { id, name }) => {
            refresh_entry(shell, doc.doc_id, id).await;
            if let Some(result) = result.as_object_mut() {
                result.insert("title".to_owned(), json!(template_docs::file_title(&name)));
            }
        }
        Some(TemplateDoc::Shared { .. }) => shell.record_stamp(&path).await,
        None => {}
    }
    Ok(result)
}

/// 共享模板打开之后有没有被别人改过（大小、修改时间），能不能写。读不出来的交给引擎去报错。
fn check_unchanged(path: &Path, recorded: Option<Stamp>) -> Result<(), RpcError> {
    let failed = |message: &str| Err(RpcError::new(ErrorCode::WriteFailed, message));
    match fs::metadata(path) {
        Ok(metadata) if recorded.is_some_and(|recorded| recorded != Stamp::of(&metadata)) => {
            failed(CHANGED)
        }
        Ok(metadata) if metadata.permissions().readonly() => {
            failed("这个模板文件是只读的，改不了。请用 另存为 存到别处，或者去掉只读属性后再保存。")
        }
        Err(error) if recorded.is_some() && error.kind() == io::ErrorKind::NotFound => failed(GONE),
        _ => Ok(()),
    }
}

/// 存过之后按现在的样子更新模板库里记的页数、尺寸、缩略图。更新不了只记日志：保存照样算成功。
async fn refresh_entry(shell: &Shell, doc_id: u32, id: String) {
    let params = TemplateInspectParams {
        path: None,
        doc_id: Some(doc_id),
    };
    let updated = match inspect(shell, params).await {
        Ok(preview) => {
            let templates = shell.templates.clone();
            blocking(move || templates.set_preview(&id, &preview)).await
        }
        Err(error) => Err(error),
    };
    if let Err(error) = updated {
        tracing::warn!("模板存好了，记着的缩略图没能更新：{}", error.message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-commands-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn builtin_templates_cannot_be_managed() {
        let error = target("builtin:sorting".to_owned()).err().unwrap();
        assert_eq!(error.message, BUILTIN_REFUSED);
        assert!(matches!(
            target("shared:0123".to_owned()),
            Ok(Target::Shared(_))
        ));
        assert!(matches!(target("1a-2b-3c".to_owned()), Ok(Target::Mine(_))));
    }

    #[test]
    fn a_shared_template_changed_by_someone_else_is_not_overwritten() {
        let dir = scratch("unchanged");
        let file = dir.join("a.pdf");
        fs::write(&file, b"old").unwrap();
        let recorded = Stamp::read(&file).unwrap();
        check_unchanged(&file, Some(recorded)).unwrap();
        check_unchanged(&file, None).unwrap();
        fs::write(&file, b"changed by someone").unwrap();
        let error = check_unchanged(&file, Some(recorded)).unwrap_err();
        assert_eq!(error.message, CHANGED);
        check_unchanged(&file, None).unwrap();

        let recorded = Stamp::read(&file).unwrap();
        let mut permissions = fs::metadata(&file).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions.clone()).unwrap();
        let error = check_unchanged(&file, Some(recorded)).unwrap_err();
        assert!(error.message.contains("只读"), "{}", error.message);
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&file, permissions).unwrap();

        fs::remove_file(&file).unwrap();
        let error = check_unchanged(&file, Some(recorded)).unwrap_err();
        assert_eq!(error.message, GONE);
        check_unchanged(&file, None).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_shared_folder_cannot_overlap_the_library_or_another_folder() {
        let root = scratch("folder");
        let library = TemplateLibrary::new(&root.join("roaming"), &root.join("local"));
        fs::create_dir_all(root.join("roaming").join("templates")).unwrap();
        fs::create_dir_all(root.join("共享").join("子")).unwrap();
        fs::create_dir_all(root.join("另一个")).unwrap();
        let folder = new_folder(&library, &[], &root.join("共享").join("")).unwrap();
        assert_eq!(folder, root.join("共享"));
        let known = [folder];
        for (picked, why) in [
            (root.join("共享"), "已经在列表里"),
            (root.join("共享").join("子"), "包着"),
            (root.clone(), "模板库"),
            (root.join("roaming"), "模板库"),
            (root.join("没有"), "找不到"),
        ] {
            let error = new_folder(&library, &known, &picked).unwrap_err();
            assert!(error.message.contains(why), "{}: {}", why, error.message);
        }
        new_folder(&library, &known, &root.join("另一个")).unwrap();
        let five: Vec<PathBuf> = (0..MAX_FOLDERS)
            .map(|i| root.join(format!("别处{i}")))
            .collect();
        let error = new_folder(&library, &five, &root.join("另一个")).unwrap_err();
        assert!(error.message.contains("最多"), "{}", error.message);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn renaming_and_recategorizing_shared_templates_never_overwrites() {
        let root = scratch("move");
        let cache = PreviewCache::new(&root.join("local"));
        let folder = root.join("共享");
        fs::create_dir_all(folder.join("标签")).unwrap();
        fs::write(folder.join("提单.pdf"), b"a").unwrap();
        fs::write(folder.join("标签").join("箱唛.pdf"), b"bb").unwrap();
        let file = |name: &str| {
            shared_templates::list(&folder)
                .unwrap()
                .into_iter()
                .find(|file| file.name == name)
                .unwrap()
        };
        let original = file("提单");
        cache.put(&original.path, original.stamp, &Preview::Locked);
        let error = move_shared(&cache, &folder, &original, "箱唛".to_owned(), "标签").unwrap_err();
        assert_eq!(error.message, DUPLICATE);
        let moved = move_shared(&cache, &folder, &original, "提单".to_owned(), "出口").unwrap();
        let shown = serde_json::to_value(&moved).unwrap();
        assert_eq!(
            (&shown["category"], &shown["locked"]),
            (&json!("出口"), &json!(true))
        );
        assert!(folder.join("出口").join("提单.pdf").is_file());
        assert_ne!(
            moved.id(),
            shared_templates::template_id(&original.path),
            "编号跟着路径变"
        );
        let renamed = move_shared(
            &cache,
            &folder,
            &file("提单"),
            "提单 A".to_owned(),
            "未分类",
        );
        assert_eq!(renamed.unwrap().name(), "提单 A");
        assert!(folder.join("提单 A.pdf").is_file());
        // 只改大小写
        let renamed = move_shared(
            &cache,
            &folder,
            &file("提单 A"),
            "提单 a".to_owned(),
            "未分类",
        );
        assert_eq!(renamed.unwrap().name(), "提单 a");
        assert_eq!(file("提单 a").name, "提单 a");
        fs::remove_dir_all(&root).unwrap();
    }

    /// 报告里要的计时：200 份共享模板第一次、第二次列出各要多久（不含引擎读预览）。平时不跑：
    /// `cargo test -p magpdf-desktop --release listing_two_hundred -- --ignored --nocapture`
    #[test]
    #[ignore = "计时用"]
    fn listing_two_hundred_shared_templates() {
        let root = scratch("timing");
        let cache = PreviewCache::new(&root.join("local"));
        let folder = root.join("共享");
        fs::create_dir_all(&folder).unwrap();
        for index in 0..200 {
            fs::write(
                folder.join(format!("模板 {index:03}.pdf")),
                vec![b'x'; 40_000],
            )
            .unwrap();
        }
        let started = std::time::Instant::now();
        let list = shared_list(&cache, &folder).unwrap();
        eprintln!("第一次（缓存是空的）{:?}", started.elapsed());
        assert_eq!(list.templates.len(), 200);
        for file in shared_templates::list(&folder).unwrap() {
            let preview = TemplatePreview {
                page_count: 1,
                page_width: 283.5,
                page_height: 425.2,
                thumbnail: Some("A".repeat(8_000)),
                overlay: false,
            };
            cache.put(&file.path, file.stamp, &Preview::Ready(preview));
        }
        for round in 2..=3 {
            let started = std::time::Instant::now();
            shared_list(&cache, &folder).unwrap();
            eprintln!("第 {round} 次（缓存都有）{:?}", started.elapsed());
        }
        fs::remove_dir_all(&root).unwrap();
    }
}
