//! 存到用户选的地方之前的公共处理（导出图片和原图、优化保存、打印到文件）：默认文件名、扩展名、对话框从哪个目录开始、能
//! 不能存到那里。保存位置一直在主进程手里，界面给不了任何路径。

use std::path::{Path, PathBuf};

use magpdf_ipc::messages::{DocInfo, ErrorCode, RpcError};

use crate::template_library::TemplateLibrary;

/// 默认文件名里文档名最多留多长（UTF-16 单位，Windows 的文件名最长 255 个）。
const MAX_STEM_UNITS: usize = 120;

/// 参数不对，说明原样给用户看。
pub(crate) fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::new(ErrorCode::InvalidArgument, message)
}

/// 主进程记着的这份开着的文档；没有开着就报错。
pub(crate) fn open_document(docs: &[DocInfo], doc_id: u32) -> Result<&DocInfo, RpcError> {
    docs.iter()
        .find(|doc| doc.doc_id == doc_id)
        .ok_or_else(|| invalid("这份文档没有打开"))
}

/// 文档名（去掉扩展名）当默认文件名的开头：去掉 Windows 文件名里不能用的字符和头尾的空格、结尾的点，太长的截短；
/// 什么都不剩就叫“未命名”。
pub(crate) fn document_stem(title: &str) -> String {
    let stem = match title.rsplit_once('.') {
        Some((stem, extension)) if extension.eq_ignore_ascii_case("pdf") => stem,
        _ => title,
    };
    let mut units = 0;
    let cleaned: String = stem
        .chars()
        .filter(|&c| !c.is_control() && !r#"<>:"/\|?*"#.contains(c))
        .take_while(|c| {
            units += c.len_utf16();
            units <= MAX_STEM_UNITS
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        return "未命名".to_owned();
    }
    // CON、NUL、COM1 这些名字（第一个点之前是它就算，带扩展名也一样）Windows 当设备用，做不了文件名
    let device = cleaned.split('.').next().unwrap_or_default().trim_end();
    let upper = device.to_ascii_uppercase();
    let numbered = |prefix: &str| {
        upper
            .strip_prefix(prefix)
            .is_some_and(|rest| matches!(rest.as_bytes(), [b'1'..=b'9']))
    };
    if ["CON", "PRN", "AUX", "NUL"].contains(&upper.as_str()) || numbered("COM") || numbered("LPT")
    {
        return format!("{device}_{}", &cleaned[device.len()..]);
    }
    cleaned.to_owned()
}

/// 扩展名不在 `accepted` 里（或者没写）时补上第一个。
pub(crate) fn with_extension(path: PathBuf, accepted: &[&str]) -> PathBuf {
    let written = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    if written.is_some_and(|written| accepted.contains(&written.as_str())) {
        return path;
    }
    let Some(extension) = accepted.first() else {
        return path;
    };
    let mut name = path.into_os_string();
    name.push(".");
    name.push(extension);
    PathBuf::from(name)
}

/// 只写一个文件时用户选的地方：扩展名不对就补上（[`with_extension`]）；补完成了已有的文件时报错，“另存为”没有问过
/// 能不能覆盖它。
pub(crate) fn single_file(chosen: PathBuf, accepted: &[&str]) -> Result<PathBuf, RpcError> {
    let path = with_extension(chosen.clone(), accepted);
    if path != chosen && path.exists() {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        return Err(invalid(format!("已经有 {name} 了，请换一个文件名")));
    }
    Ok(path)
}

/// 对话框从文档所在的目录开始（草稿、我的模板除外：它们在本程序自己的目录里，用户不该往那里存东西）。
pub(crate) fn start_beside(dialog: rfd::AsyncFileDialog, doc: &DocInfo) -> rfd::AsyncFileDialog {
    match start_directory(doc) {
        Some(dir) => dialog.set_directory(dir),
        None => dialog,
    }
}

fn start_directory(doc: &DocInfo) -> Option<&Path> {
    let own = doc.draft == Some(true) || doc.template.as_ref().is_some_and(|t| !t.shared);
    Path::new(&doc.path).parent().filter(|_| !own)
}

/// 默认文件名是这份文档的名字时用的：我的模板的标题是“名称.pdf”，名称里可以有 `/`、`:` 这些文件名里不能用的字符。
pub(crate) fn document_file_name(doc: &DocInfo) -> String {
    if doc
        .template
        .as_ref()
        .is_some_and(|template| !template.shared)
    {
        format!("{}.pdf", document_stem(&doc.title))
    } else {
        doc.title.clone()
    }
}

/// 能不能存到 `path`：不能存进模板库和草稿目录；写单个文件（`is_file`）时也不能是正开着的文档。可以的话登记成
/// 私密串：以后日志里出现这个路径、文件名都会被换掉（方案 13.4）。
pub(crate) fn check_location(
    templates: &TemplateLibrary,
    docs: &[DocInfo],
    path: &Path,
    is_file: bool,
) -> Result<(), RpcError> {
    if templates.protects(path) {
        return Err(invalid("请在模板库和草稿目录之外保存"));
    }
    let wanted = path.to_string_lossy().to_lowercase();
    if is_file && docs.iter().any(|doc| doc.path.to_lowercase() == wanted) {
        return Err(invalid("这份文件正开着，请换一个文件名"));
    }
    magpdf_diag::scrub::note_private_path(path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_document_name_becomes_a_legal_file_name() {
        for (title, stem) in [
            ("标签.pdf", "标签"),
            ("Box.Label.PDF", "Box.Label"),
            ("提单 v1.2", "提单 v1.2"),
            (r#"a<b>c:d"e/f\g|h?i*j.pdf"#, "abcdefghij"),
            (" 结尾有点 . . .pdf", "结尾有点"),
            ("??.pdf", "未命名"),
            ("con.pdf", "con_"),
            ("LPT3.x.pdf", "LPT3_.x"),
            ("COM10.pdf", "COM10"),
        ] {
            assert_eq!(document_stem(title), stem, "{title}");
        }
        let long = "长".repeat(300);
        assert_eq!(document_stem(&long).chars().count(), 120);
        // 按 UTF-16 算，代理对不切开
        let wide = "𠀀".repeat(100);
        assert_eq!(document_stem(&wide).chars().count(), 60);
    }

    #[test]
    fn the_saved_name_gets_an_accepted_extension() {
        for (path, accepted, expected) in [
            (r"D:\a.png", &["png"][..], r"D:\a.png"),
            (r"D:\a.PNG", &["png"][..], r"D:\a.PNG"),
            (r"D:\a.jpeg", &["jpg", "jpeg"][..], r"D:\a.jpeg"),
            (r"D:\a", &["jpg", "jpeg"][..], r"D:\a.jpg"),
            (r"D:\v1.2", &["png"][..], r"D:\v1.2.png"),
            (r"D:\a.jpg", &["png"][..], r"D:\a.jpg.png"),
            (r"D:\提单-优化", &["pdf"][..], r"D:\提单-优化.pdf"),
        ] {
            assert_eq!(
                with_extension(PathBuf::from(path), accepted),
                PathBuf::from(expected),
                "{path}"
            );
        }
    }

    /// 补了扩展名才撞上已有的文件时不覆盖它。
    #[test]
    fn adding_the_extension_never_overwrites_a_file() {
        let dir = std::env::temp_dir().join(format!("magpdf-location-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.pdf"), b"old").unwrap();
        let error = single_file(dir.join("a"), &["pdf"]).unwrap_err();
        assert!(error.message.contains("a.pdf"), "{}", error.message);
        // 写了扩展名的是“另存为”问过要覆盖的
        assert_eq!(
            single_file(dir.join("a.pdf"), &["pdf"]).unwrap(),
            dir.join("a.pdf")
        );
        assert_eq!(
            single_file(dir.join("b"), &["pdf"]).unwrap(),
            dir.join("b.pdf")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn doc(path: &str, title: &str, draft: bool, template: Option<bool>) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_owned(),
            title: title.to_owned(),
            page_count: 1,
            page_width: 0.0,
            page_height: 0.0,
            unsaved: false,
            version: 0,
            draft: draft.then_some(true),
            signed: None,
            encrypted: None,
            permissions: None,
            template: template.map(|shared| magpdf_ipc::messages::DocTemplate {
                name: title.trim_end_matches(".pdf").to_owned(),
                shared,
            }),
            tagged: None,
            form_fields: None,
            pdfa: None,
        }
    }

    /// 我的模板：对话框不从模板库开始，默认文件名里不能用的字符去掉；共享模板、普通文档照旧。
    #[test]
    fn dialogs_neither_start_in_the_library_nor_use_illegal_names() {
        let mine = doc(
            r"C:\lib\1-2-3\template.pdf",
            "箱唛/A:1.pdf",
            false,
            Some(false),
        );
        assert_eq!(start_directory(&mine), None);
        assert_eq!(document_file_name(&mine), "箱唛A1.pdf");
        let shared = doc(r"D:\s\提单.pdf", "提单.pdf", false, Some(true));
        assert_eq!(start_directory(&shared), Some(Path::new(r"D:\s")));
        assert_eq!(document_file_name(&shared), "提单.pdf");
        let plain = doc(r"D:\a\b.PDF", "b.PDF", false, None);
        assert_eq!(start_directory(&plain), Some(Path::new(r"D:\a")));
        assert_eq!(document_file_name(&plain), "b.PDF");
        let draft = doc(r"C:\drafts\x\未命名-1.pdf", "未命名-1.pdf", true, None);
        assert_eq!(start_directory(&draft), None);
    }
}
