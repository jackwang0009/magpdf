//! 导出原图（《接口协议》12.3）：主进程这边的两个命令。单证里的 Logo、货物照片、扫描页要原样取出来：取的是文件里那张图
//! 本身（JPEG 的字节原样取出来，别的图重编成 PNG，像素不缩放），不是把页面画一遍（那是导出为图片，[`crate::export`]）。
//! 只读，不改文档。
//!
//! - `export_original`：问引擎这张图导出来是什么格式（`obj.imageSource`），按格式弹“另存为”，再请引擎写出去
//!   （`obj.exportImage`）。默认名是 `文档名-图片.jpg`（`.png`）；选位置、查位置和导出图片是一套，
//!   [`export::OUTPUT_ENV`] 有值时也不弹对话框（测试用）。返回写出的文件名、原图的像素大小和一个号，用户取消了选位置
//!   返回 null。
//! - `export_original_reveal`：拿那个号在资源管理器里选中写出的文件。
//!
//! 路径一直在主进程手里。图片全由引擎写（同目录临时文件再改名），主进程不写，出错时不会留下半个文件。日志里不记路径和
//! 文件名。

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use magpdf_ipc::messages::{
    DocInfo, ErrorCode, ExportFormat, ExportOriginalParams, ImageSource, ObjExportImageParams,
    ObjImageSourceParams, OriginalExported, RpcError, method,
};
use serde::Serialize;
use tauri::WebviewWindow;

use crate::app::Shell;
use crate::export;
use crate::save_location::{document_stem, invalid, open_document};

/// “打开文件夹”最多记最近几次写出的文件。
const MAX_WRITTEN: usize = 50;

/// 写出过的原图（只记在内存里，最多最近 [`MAX_WRITTEN`] 个）：号 → 路径。
#[derive(Debug, Default)]
pub(crate) struct Written(Mutex<WrittenFiles>);

#[derive(Debug, Default)]
struct WrittenFiles {
    /// 发出去的最后一个号。
    last_id: u32,
    /// 按写出的先后，旧的在前。
    files: VecDeque<(u32, PathBuf)>,
}

impl Written {
    /// 记下写好的一个文件，返回它的号。超过 [`MAX_WRITTEN`] 个时忘掉最早的。
    fn remember(&self, path: PathBuf) -> u32 {
        // 文件已经写好了，记账的锁出过事也照样给号
        let mut written = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        written.last_id = written.last_id.wrapping_add(1);
        let id = written.last_id;
        written.files.push_back((id, path));
        if written.files.len() > MAX_WRITTEN {
            written.files.pop_front();
        }
        id
    }

    /// 这个号写出的文件；没有这个号（太早的已经忘掉了）是 `None`。
    fn find(&self, id: u32) -> Option<PathBuf> {
        let written = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        written
            .files
            .iter()
            .find(|(known, _)| *known == id)
            .map(|(_, path)| path.clone())
    }
}

/// 命令 `export_original`：见模块说明。用户取消了选位置返回 `None`。
pub(crate) async fn export_original(
    window: WebviewWindow,
    shell: &Shell,
    params: ExportOriginalParams,
) -> Result<Option<OriginalExported>, RpcError> {
    let docs = shell.docs();
    let doc = open_document(&docs, params.doc_id)?;
    // 引擎重启之后文档编号重新分配：记下现在是哪个引擎进程，对话框关掉时对一下
    let engine = shell.supervisor.engine_pid();
    let question = ObjImageSourceParams {
        doc_id: params.doc_id,
        id: params.id,
    };
    let source = ask_engine(shell, method::OBJ_IMAGE_SOURCE, &question).await?;
    let name = default_name(doc, source.format);
    let chosen = export::ask_image_file(&window, doc, "导出原图", name, source.format).await?;
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    // 对话框开着的工夫里，文档可能关了，引擎可能重启过（文档编号重新分配，同一个号可能成了别的文档；进程号也可能
    // 被系统再用，所以连路径一起对），也可能又打开了别的文件（下面查位置要用现在的清单）
    let docs = shell.docs();
    let still = open_document(&docs, params.doc_id)?;
    if shell.supervisor.engine_pid() != engine || still.path != doc.path {
        return Err(ErrorCode::EngineRestarted.error());
    }
    let path = export::image_file(&shell.templates, &docs, chosen, source.format)?;
    let order = ObjExportImageParams {
        doc_id: params.doc_id,
        id: params.id,
        path: path.to_string_lossy().into_owned(),
        format: source.format,
    };
    let written = ask_engine(shell, method::OBJ_EXPORT_IMAGE, &order).await?;
    let name = export::name_of(&path);
    Ok(Some(OriginalExported {
        export_id: shell.originals.remember(path),
        name,
        width: written.width,
        height: written.height,
        cropped: written.cropped,
    }))
}

/// 命令 `export_original_reveal`：在资源管理器里选中某次写出的文件。没有这个号、文件已经不在了时报错。
pub(crate) fn reveal(written: &Written, export_id: u32) -> Result<(), RpcError> {
    let file = written
        .find(export_id)
        .ok_or_else(|| invalid("没有这次导出的记录"))?;
    export::reveal_image(&file)
}

/// 请引擎做 `obj.imageSource`、`obj.exportImage`，两个方法返回的是同一种东西。引擎报的错原样带回去。
async fn ask_engine(
    shell: &Shell,
    method: &str,
    params: &impl Serialize,
) -> Result<ImageSource, RpcError> {
    let params = serde_json::to_value(params)
        .map_err(|_| ErrorCode::Internal.error_with("导出原图的参数编不出来"))?;
    let value = shell.supervisor.request(method, params).await?;
    serde_json::from_value(value)
        .map_err(|e| ErrorCode::Internal.error_with(format!("{method} 的返回值看不懂：{e}")))
}

/// “另存为”里默认的文件名：`文档名-图片.jpg`（`.png`），后缀跟着实际的格式。
fn default_name(doc: &DocInfo, format: ExportFormat) -> String {
    let stem = document_stem(&doc.title);
    format!("{stem}-图片.{}", export::extension(format))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::template_library::TemplateLibrary;

    fn doc(path: &str, title: &str) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_owned(),
            title: title.to_owned(),
            version: 0,
            page_count: 1,
            page_width: 100.0,
            page_height: 100.0,
            unsaved: false,
            draft: None,
            signed: None,
            encrypted: None,
        }
    }

    /// 一个空的临时目录，带模板库和草稿目录。
    fn workspace(name: &str) -> (PathBuf, TemplateLibrary) {
        let root =
            std::env::temp_dir().join(format!("magpdf-original-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (roaming, local) = (root.join("roaming"), root.join("local"));
        std::fs::create_dir_all(roaming.join("templates")).unwrap();
        std::fs::create_dir_all(local.join("drafts")).unwrap();
        let templates = TemplateLibrary::new(&roaming, &local);
        (root, templates)
    }

    fn refused(result: Result<PathBuf, RpcError>) -> String {
        let error = result.unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument.code());
        error.message
    }

    #[test]
    fn the_default_name_is_the_document_name_plus_picture_in_the_real_format() {
        for (title, format, expected) in [
            ("提单.pdf", ExportFormat::Jpeg, "提单-图片.jpg"),
            ("提单.pdf", ExportFormat::Png, "提单-图片.png"),
            ("没有后缀", ExportFormat::Png, "没有后缀-图片.png"),
            ("v1.2.final.PDF", ExportFormat::Jpeg, "v1.2.final-图片.jpg"),
            ("照片.jpg", ExportFormat::Jpeg, "照片.jpg-图片.jpg"),
            (
                r#"a<b>:"c/d\e|f?g*.pdf"#,
                ExportFormat::Jpeg,
                "abcdefg-图片.jpg",
            ),
            (" . . .pdf", ExportFormat::Png, "未命名-图片.png"),
            ("con.pdf", ExportFormat::Png, "con_-图片.png"),
        ] {
            assert_eq!(default_name(&doc("", title), format), expected, "{title}");
        }
        let long = format!("{}.pdf", "长".repeat(300));
        assert_eq!(
            default_name(&doc("", &long), ExportFormat::Jpeg),
            format!("{}-图片.jpg", "长".repeat(120))
        );
    }

    #[test]
    fn the_extension_follows_the_real_format() {
        let (root, templates) = workspace("extension");
        for (chosen, format, expected) in [
            ("a", ExportFormat::Jpeg, "a.jpg"),
            ("a.jpg", ExportFormat::Jpeg, "a.jpg"),
            ("a.JPG", ExportFormat::Jpeg, "a.JPG"),
            ("a.jpeg", ExportFormat::Jpeg, "a.jpeg"),
            ("a.png", ExportFormat::Jpeg, "a.png.jpg"),
            ("a", ExportFormat::Png, "a.png"),
            ("a.PNG", ExportFormat::Png, "a.PNG"),
            ("a.jpg", ExportFormat::Png, "a.jpg.png"),
            ("v1.2", ExportFormat::Png, "v1.2.png"),
        ] {
            let file = export::image_file(&templates, &[], root.join(chosen), format);
            assert_eq!(file.unwrap(), root.join(expected), "{chosen}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// 补了扩展名才撞上已有的文件时不覆盖它；自己写了扩展名的，“另存为”已经问过要不要覆盖。
    #[test]
    fn a_file_that_only_clashes_after_adding_the_extension_is_not_overwritten() {
        let (root, templates) = workspace("clash");
        std::fs::write(root.join("a.jpg"), b"old").unwrap();
        let jpeg = ExportFormat::Jpeg;
        let message = refused(export::image_file(&templates, &[], root.join("a"), jpeg));
        assert!(message.contains("a.jpg"), "{message}");
        let written = export::image_file(&templates, &[], root.join("a.jpg"), jpeg).unwrap();
        assert_eq!(written, root.join("a.jpg"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn open_documents_the_template_library_and_drafts_are_never_overwritten() {
        let (root, templates) = workspace("protected");
        // 打开着的文件叫什么后缀都有可能；Windows 的路径不分大小写
        let open = [doc(&root.join("Scan.JPG").to_string_lossy(), "Scan.JPG")];
        let jpeg = ExportFormat::Jpeg;
        let message = refused(export::image_file(
            &templates,
            &open,
            root.join("scan.jpg"),
            jpeg,
        ));
        assert!(message.contains("正开着"), "{message}");
        for place in [
            Path::new("roaming/templates/a.jpg"),
            Path::new("local/drafts/a.jpg"),
        ] {
            let message = refused(export::image_file(&templates, &[], root.join(place), jpeg));
            assert!(message.contains("模板库和草稿目录"), "{message}");
        }
        assert!(export::image_file(&templates, &open, root.join("b.jpg"), jpeg).is_ok());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn only_the_last_fifty_written_files_are_remembered() {
        let written = Written::default();
        let ids: Vec<u32> = (0..=MAX_WRITTEN)
            .map(|n| written.remember(PathBuf::from(format!("{n}.png"))))
            .collect();
        assert_eq!(MAX_WRITTEN, 50);
        assert_eq!(ids, (1..=51).collect::<Vec<u32>>());
        assert_eq!(written.find(1), None);
        assert_eq!(written.find(2), Some(PathBuf::from("1.png")));
        assert_eq!(written.find(51), Some(PathBuf::from("50.png")));
        assert_eq!(written.find(0), None);
        assert_eq!(written.find(52), None);
    }

    #[test]
    fn opening_the_folder_fails_for_an_unknown_number_or_a_missing_file() {
        let written = Written::default();
        let error = reveal(&written, 1).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument.code());
        assert_eq!(error.message, "没有这次导出的记录");
        let id = written.remember(std::env::temp_dir().join("magpdf-没有这个文件.png"));
        let error = reveal(&written, id).unwrap_err();
        assert_eq!(error.code, ErrorCode::FileNotFound.code());
        assert_eq!(error.message, "图片已经不在原来的地方了");
    }
}
