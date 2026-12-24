//! 共享模板文件夹（方案 10.1，《文件私有数据格式规范》9.1）：用户选的普通文件夹（同步盘、网络共享），里面直接放
//! PDF：文件名（去掉 `.pdf`）就是模板名，第一层子文件夹的名字就是分类，放在最外层的是“未分类”。同事用资源管理器
//! 放进去、改名、删除都算数，所以每次现列，不另记清单。
//!
//! 只看最外层和第一层子文件夹里的 `.pdf`；`.`、`~$` 开头的和隐藏、系统属性的不看。
//!
//! 这里的函数都要读写磁盘（可能是慢的网络盘），要在 `spawn_blocking` 里调。

use std::fmt::Write as _;
use std::fs;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use magpdf_ipc::messages::{ErrorCode, RpcError};
use serde::Serialize;
use sha2::{Digest, Sha256};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM, MOVE_FILE_FLAGS, MoveFileExW,
};
use windows::core::PCWSTR;

use crate::template_docs::{Stamp, path_key};

/// 最多几个共享文件夹。
pub(crate) const MAX_FOLDERS: usize = 5;
/// 一个共享文件夹最多列几份。
pub(crate) const MAX_LISTED: usize = 500;
/// 直接放在共享文件夹最外层的模板的分类。
pub(crate) const UNCATEGORIZED: &str = "未分类";
/// 共享文件夹编号的前缀。
const FOLDER_PREFIX: &str = "shared-";
/// 共享模板编号的前缀。
pub(crate) const TEMPLATE_PREFIX: &str = "shared:";

/// 给界面的一个共享文件夹。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct TemplateFolder {
    pub(crate) id: String,
    pub(crate) path: String,
    /// 文件夹自己的名字。
    pub(crate) name: String,
}

impl TemplateFolder {
    pub(crate) fn new(path: &Path) -> Self {
        Self {
            id: folder_id(path),
            path: path.to_string_lossy().into_owned(),
            name: folder_name(path),
        }
    }
}

/// 文件夹里的一份模板。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SharedFile {
    pub(crate) path: PathBuf,
    pub(crate) name: String,
    pub(crate) category: String,
    pub(crate) stamp: Stamp,
}

/// 文件夹的编号：`shared-` 加完整路径（小写）SHA-256 的前 16 位十六进制。
pub(crate) fn folder_id(folder: &Path) -> String {
    format!("{FOLDER_PREFIX}{}", hex_digest(&path_key(folder), 16))
}

/// 共享模板的编号：`shared:` 加完整路径（小写）SHA-256 的前 32 位十六进制。
pub(crate) fn template_id(file: &Path) -> String {
    format!("{TEMPLATE_PREFIX}{}", hex_digest(&path_key(file), 32))
}

/// SHA-256 的前 `digits` 位十六进制。
pub(crate) fn hex_digest(text: &str, digits: usize) -> String {
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(text.as_bytes()) {
        let _ = write!(hex, "{byte:02x}");
    }
    hex.truncate(digits);
    hex
}

/// 文件夹自己的名字（界面上显示）；盘符、共享根目录没有“最后一段”，取路径里最后那一节。
pub(crate) fn folder_name(folder: &Path) -> String {
    folder.file_name().map_or_else(
        || {
            folder
                .to_string_lossy()
                .trim_end_matches(['\\', '/'])
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or_default()
                .to_owned()
        },
        |name| name.to_string_lossy().into_owned(),
    )
}

/// 共享模板的名称：文件名去掉 `.pdf`。
pub(crate) fn template_name(file: &Path) -> String {
    file.file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// `.`、`~$` 开头的不看（Office 打开时的占位文件、没写完的临时文件）。
fn skipped_name(name: &str) -> bool {
    name.starts_with('.') || name.starts_with("~$")
}

/// `file` 是不是 `folder` 里算模板的 PDF：最外层或第一层子文件夹里的 `.pdf`，名字不以 `.`、`~$` 开头。两个都是
/// [`path_key`] 的写法。只看路径，认模板时用。
pub(crate) fn contains_template(folder: &str, file: &str) -> bool {
    let Some(rest) = file
        .strip_prefix(folder)
        .and_then(|rest| rest.strip_prefix('\\'))
    else {
        return false;
    };
    let parts: Vec<&str> = rest.split('\\').collect();
    parts.len() <= 2 && parts.iter().all(|part| !skipped_name(part)) && rest.ends_with(".pdf")
}

/// 文件夹里看得见的一项。
struct Visible {
    path: PathBuf,
    name: String,
    metadata: fs::Metadata,
}

/// 文件夹里看得见的项：`.`、`~$` 开头的和隐藏、系统属性的不看。
fn visible(folder: &Path) -> io::Result<Vec<Visible>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if skipped_name(&name) {
            continue;
        }
        let path = entry.path();
        let Ok(mut metadata) = entry.metadata() else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            let Ok(target) = fs::metadata(&path) else {
                continue;
            };
            metadata = target;
        }
        if metadata.file_attributes() & (FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0) != 0 {
            continue;
        }
        found.push(Visible {
            path,
            name,
            metadata,
        });
    }
    Ok(found)
}

fn shared_file(entry: Visible, category: &str) -> Option<SharedFile> {
    let pdf = entry
        .path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"));
    (pdf && entry.metadata.is_file()).then(|| SharedFile {
        name: template_name(&entry.path),
        category: category.to_owned(),
        stamp: Stamp::of(&entry.metadata),
        path: entry.path,
    })
}

/// 列出 `folder` 里的模板，按分类、名称排好。文件夹本身读不了是错误，读不了的子文件夹跳过。
pub(crate) fn list(folder: &Path) -> io::Result<Vec<SharedFile>> {
    let mut files = Vec::new();
    for entry in visible(folder)? {
        if entry.metadata.is_dir() {
            match visible(&entry.path) {
                Ok(inner) => files.extend(
                    inner
                        .into_iter()
                        .filter_map(|file| shared_file(file, &entry.name)),
                ),
                Err(error) => tracing::warn!("共享文件夹里的一个子文件夹读不了：{error}"),
            }
        } else if let Some(file) = shared_file(entry, UNCATEGORIZED) {
            files.push(file);
        }
    }
    files.sort_by(|a, b| {
        a.category
            .cmp(&b.category)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(files)
}

/// 按编号找共享模板：把各个文件夹重新列一遍去对。返回它所在的文件夹和它自己。
pub(crate) fn find(folders: &[PathBuf], id: &str) -> Result<(PathBuf, SharedFile), RpcError> {
    for folder in folders {
        let Ok(files) = list(folder) else {
            continue;
        };
        if let Some(file) = files.into_iter().find(|file| template_id(&file.path) == id) {
            return Ok((folder.clone(), file));
        }
    }
    Err(RpcError::new(
        ErrorCode::FileNotFound,
        "找不到这份模板，可能被移走或者改名了",
    ))
}

/// 同一个分类里同名的模板（分类、名称都不分大小写）；`except` 是正在改的那一份。
pub(crate) fn duplicate<'a>(
    files: &'a [SharedFile],
    category: &str,
    name: &str,
    except: Option<&Path>,
) -> Option<&'a SharedFile> {
    let category = category.to_lowercase();
    let name = name.to_lowercase();
    let except = except.map(path_key);
    files.iter().find(|file| {
        file.category.to_lowercase() == category
            && file.name.to_lowercase() == name
            && Some(path_key(&file.path)) != except
    })
}

/// 共享文件夹里的名称、分类要能当文件名、文件夹名：`\ / : * ? " < > |` 不行，不能以空格、句点结尾，不能是 Windows
/// 保留名；`.`、`~$` 开头的列不出来，也不行。`what` 是“名称”或“分类”。
pub(crate) fn check_file_name(text: &str, what: &str) -> Result<(), RpcError> {
    let invalid = |message: String| Err(RpcError::new(ErrorCode::InvalidArgument, message));
    let mut bad: Vec<String> = Vec::new();
    for c in text.chars().filter(|c| r#"\/:*?"<>|"#.contains(*c)) {
        let c = c.to_string();
        if !bad.contains(&c) {
            bad.push(c);
        }
    }
    if !bad.is_empty() {
        return invalid(format!("共享模板的{what}里不能有 {}", bad.join(" ")));
    }
    if text.ends_with([' ', '.']) {
        return invalid(format!("共享模板的{what}不能以空格或句点结尾"));
    }
    if skipped_name(text) {
        return invalid(format!("共享模板的{what}不能以“.”或“~$”开头"));
    }
    if is_device_name(text) {
        return invalid(format!(
            "“{text}”是 Windows 的保留名，不能用作共享模板的{what}"
        ));
    }
    Ok(())
}

/// CON、NUL、COM1 这些（第一个点之前是它就算）Windows 当设备用，做不了文件名。
fn is_device_name(text: &str) -> bool {
    let stem = text
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|rest| {
            let mut chars = rest.chars();
            matches!(chars.next(), Some('0'..='9' | '¹' | '²' | '³')) && chars.next().is_none()
        })
    })
}

/// 分类在 `folder` 里对应的目录：“未分类”是最外层，别的是同名（不分大小写）的第一层子文件夹；还没有的话就是要新建
/// 的那个。
pub(crate) fn category_dir(folder: &Path, category: &str) -> Result<PathBuf, RpcError> {
    if category == UNCATEGORIZED {
        return Ok(folder.to_owned());
    }
    let wanted = category.to_lowercase();
    let entries = visible(folder).map_err(|error| folder_error(folder, &error))?;
    if let Some(found) = entries
        .into_iter()
        .find(|entry| entry.metadata.is_dir() && entry.name.to_lowercase() == wanted)
    {
        return Ok(found.path);
    }
    let dir = folder.join(category);
    // 有这个名字却看不见：隐藏、系统的文件夹，写进去也列不出来
    if dir.exists() {
        return Err(RpcError::new(
            ErrorCode::InvalidArgument,
            format!("共享文件夹里的“{category}”是隐藏的或者不是文件夹，换一个分类名称"),
        ));
    }
    Ok(dir)
}

/// 长路径改成 `\\?\` 写法：直接调系统接口时不这样，超过 260 个字符就打不开。
fn verbatim(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if text.encode_utf16().count() < 248 || text.starts_with(r"\\?\") {
        return path.to_owned();
    }
    let full = std::path::absolute(path).unwrap_or_else(|_| path.to_owned());
    let full = full.to_string_lossy();
    match full.strip_prefix(r"\\") {
        Some(unc) => PathBuf::from(format!(r"\\?\UNC\{unc}")),
        None => PathBuf::from(format!(r"\\?\{full}")),
    }
}

/// 改名，目标已经在的话报错（不覆盖）。`std::fs::rename` 在 Windows 上会覆盖目标文件，这里不能用。只改大小写也行。
pub(crate) fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    let wide = |path: &Path| -> Vec<u16> {
        verbatim(path)
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect()
    };
    let (from, to) = (wide(from), wide(to));
    // SAFETY: 两个指针指向以 0 结尾的 UTF-16 字符串，调用期间一直有效。
    unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVE_FILE_FLAGS(0),
        )
    }
    .map_err(|error| {
        // HRESULT_FROM_WIN32 换回 Win32 错误码，才认得出是哪一种
        let code = error.code().0;
        let win32 = if (code.cast_unsigned() >> 16) == 0x8007 {
            code & 0xFFFF
        } else {
            code
        };
        io::Error::from_raw_os_error(win32)
    })
}

/// 改共享文件夹里的文件出错时给用户看的话。
pub(crate) fn file_error(path: &Path, error: &io::Error) -> RpcError {
    let failed = |message: &str| RpcError::new(ErrorCode::WriteFailed, message);
    // ERROR_SHARING_VIOLATION、ERROR_LOCK_VIOLATION
    if matches!(error.raw_os_error(), Some(32 | 33)) {
        return failed("文件正被别的程序占着（也可能是同事正开着它），稍后再试");
    }
    match error.kind() {
        io::ErrorKind::NotFound => {
            failed("找不到这个文件或文件夹，可能被移走、改名了，或者网络盘没连上")
        }
        io::ErrorKind::PermissionDenied
            if fs::metadata(path).is_ok_and(|meta| meta.permissions().readonly()) =>
        {
            failed("这个文件是只读的，改不了。去掉只读属性后再试")
        }
        io::ErrorKind::PermissionDenied => failed("没有权限改共享文件夹里的这个文件"),
        io::ErrorKind::AlreadyExists => {
            RpcError::new(ErrorCode::InvalidArgument, "已经有同名的模板")
        }
        _ => failed("读写共享文件夹出错，稍后再试"),
    }
}

/// 打不开共享文件夹时给用户看的话。
pub(crate) fn folder_error(folder: &Path, error: &io::Error) -> RpcError {
    let reason = match error.kind() {
        io::ErrorKind::NotFound => "找不到这个文件夹，可能被移走、改名了，或者网络盘没连上",
        io::ErrorKind::PermissionDenied => "没有权限访问",
        _ => "读不了，网络盘可能断开了",
    };
    RpcError::new(
        ErrorCode::FileNotFound,
        format!("打不开共享文件夹“{}”：{reason}", folder_name(folder)),
    )
}

#[cfg(test)]
mod tests {
    use std::fs::File;

    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("magpdf-shared-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"%PDF").unwrap();
    }

    fn hide(path: &Path) {
        use std::process::Command;
        let status = Command::new("attrib")
            .arg("+h")
            .arg(path)
            .status()
            .expect("attrib");
        assert!(status.success());
    }

    #[test]
    fn only_pdfs_on_the_first_two_levels_are_templates() {
        let root = scratch("list");
        for file in [
            "提单.pdf",
            "箱唛.PDF",
            "标签/进仓.pdf",
            "标签/更深/不看.pdf",
            ".隐藏开头.pdf",
            "~$提单.pdf",
            ".隐藏目录/不看.pdf",
            "说明.txt",
            "属性隐藏.pdf",
            "藏起来的/不看.pdf",
        ] {
            touch(&root.join(file));
        }
        fs::create_dir_all(root.join("空目录.pdf")).unwrap();
        hide(&root.join("属性隐藏.pdf"));
        hide(&root.join("藏起来的"));
        let files = list(&root).unwrap();
        let listed: Vec<_> = files
            .iter()
            .map(|file| (file.category.as_str(), file.name.as_str()))
            .collect();
        assert_eq!(
            listed,
            [("未分类", "提单"), ("未分类", "箱唛"), ("标签", "进仓")]
        );
        assert_eq!(files[0].stamp.size, 4);
        // 按路径认模板的规则和列出来的一样（属性看不出来，只看路径）
        let folder = path_key(&root);
        for (file, expected) in [
            ("提单.pdf", true),
            ("标签/进仓.pdf", true),
            ("标签/更深/不看.pdf", false),
            (".隐藏开头.pdf", false),
            ("标签/~$进仓.pdf", false),
            ("说明.txt", false),
        ] {
            let key = path_key(&root.join(file));
            assert_eq!(contains_template(&folder, &key), expected, "{file}");
        }
        assert!(!contains_template(
            &folder,
            &path_key(Path::new(r"C:\别处\a.pdf"))
        ));

        let (found_in, found) = find(
            std::slice::from_ref(&root),
            &template_id(&root.join("标签/进仓.pdf")),
        )
        .unwrap();
        assert_eq!((found_in, found.name.as_str()), (root.clone(), "进仓"));
        let missing = find(std::slice::from_ref(&root), "shared:00").unwrap_err();
        assert!(
            missing.message.contains("找不到这份模板"),
            "{}",
            missing.message
        );
        assert!(list(&root.join("没有")).is_err());

        assert_eq!(category_dir(&root, "未分类").unwrap(), root);
        assert_eq!(category_dir(&root, "标签").unwrap(), root.join("标签"));
        assert_eq!(category_dir(&root, "新分类").unwrap(), root.join("新分类"));
        assert!(category_dir(&root, "藏起来的").is_err());
        assert!(duplicate(&files, "标签", "进仓", None).is_some());
        assert!(duplicate(&files, "未分类", "提单", Some(&root.join("提单.pdf"))).is_none());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn ids_ignore_case_and_path_spelling() {
        let id = template_id(Path::new(r"D:\共享\标签\A.pdf"));
        assert_eq!(id.len(), TEMPLATE_PREFIX.len() + 32);
        assert_eq!(template_id(Path::new(r"d:/共享/标签/a.PDF")), id);
        let folder = folder_id(Path::new(r"D:\共享"));
        assert_eq!(folder.len(), FOLDER_PREFIX.len() + 16);
        assert_eq!(folder_id(Path::new(r"\\?\D:\共享\")), folder);
        assert_eq!(folder_name(Path::new(r"D:\共享\单证模板")), "单证模板");
        assert_eq!(folder_name(Path::new(r"D:\")), "D:");
        assert_eq!(folder_name(Path::new(r"\\服务器\单证")), "单证");
    }

    #[test]
    fn names_that_cannot_be_files_are_refused_with_the_reason() {
        for good in ["提单", "A.B 版", "CON2版", "COM", "LPT10"] {
            check_file_name(good, "名称").unwrap();
        }
        let error = check_file_name("a/b:c/d", "名称").unwrap_err();
        assert_eq!(error.message, "共享模板的名称里不能有 / :");
        for bad in [
            "句点结尾.",
            "con",
            "NUL.版",
            "com1",
            "LPT¹",
            ".开头",
            "~$开头",
        ] {
            assert!(check_file_name(bad, "分类").is_err(), "{bad}");
        }
    }

    #[test]
    fn renaming_never_overwrites_but_can_change_the_case() {
        let root = scratch("rename");
        let first = root.join("a.pdf");
        let second = root.join("b.pdf");
        fs::write(&first, b"first").unwrap();
        fs::write(&second, b"second").unwrap();
        let error = rename_no_replace(&first, &second).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(file_error(&second, &error).message, "已经有同名的模板");
        assert_eq!(fs::read(&second).unwrap(), b"second");

        rename_no_replace(&first, &root.join("A.pdf")).unwrap();
        let names: Vec<_> = list(&root)
            .unwrap()
            .into_iter()
            .map(|file| file.name)
            .collect();
        assert_eq!(names, ["A", "b"]);

        // 被别的程序独占着的
        use std::os::windows::fs::OpenOptionsExt;
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&second)
            .unwrap();
        let error = rename_no_replace(&second, &root.join("c.pdf")).unwrap_err();
        assert!(
            file_error(&second, &error).message.contains("占着"),
            "{error}"
        );
        drop(held);

        // 超过 260 个字符的路径
        let deep = root
            .join("很长的分类名称".repeat(20))
            .join("很长的模板名称".repeat(14));
        let long = deep.join("x.pdf");
        fs::create_dir_all(&deep).unwrap();
        File::create(&long).unwrap();
        rename_no_replace(&long, &deep.join("y.pdf")).unwrap();
        assert!(deep.join("y.pdf").is_file());
        fs::remove_dir_all(&root).unwrap();
    }
}
