//! 优化保存（《接口协议》12.3，方案 9.1）：主进程这边的两个命令，和另存为一样分两步——界面在选好位置之后、起任务
//! 之前写识别文字层，取消时开着的文档就没有改动。
//!
//! - `choose_optimize_path`：已签名、加密的文档不做；弹“另存为”，记下用户选的地方（和另存为的分开记）。
//! - `optimize_save`：和导出图片一个做法：请引擎用 `doc.writeCopy` 把文档现在的样子（连同没保存的修改）完整写成
//!   快照（放在打印快照那个临时目录里），起任务进程（[`crate::batch_job`]）做无损优化、逐页自检，写到选的地方。开着
//!   的文档不受影响：还是原来的文件、原来没保存的状态。
//!
//! [`OUTPUT_ENV`] 有值时不弹对话框（测试用）。不能存到开着的文档上、模板库和草稿目录。日志里不记路径和文件名。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use magpdf_ipc::messages::{
    DocInfo, DocWriteCopyParams, DocWriteCopyResult, ErrorCode, JobKind, JobSpec, OptimizeStarted,
    RpcError, method,
};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::app::Shell;
use crate::batch_job::{self, JobResult};
use crate::printing;
use crate::save_location::{check_location, document_stem, invalid, single_file, start_beside};

/// 测试用：设了这个环境变量就不弹对话框，直接写到它指的文件。平时不用设。
pub(crate) const OUTPUT_ENV: &str = "MAGPDF_OPTIMIZE_OUTPUT";

/// 优化保存选好了还没存的地方（docId → 路径）。再选一次换掉上一次的；存的时候取走。
#[derive(Debug, Default)]
pub(crate) struct ChosenPaths(Mutex<HashMap<u32, PathBuf>>);

impl ChosenPaths {
    fn choose(&self, doc_id: u32, path: PathBuf) -> Result<(), RpcError> {
        self.0
            .lock()
            .map_err(|_| ErrorCode::Internal.error())?
            .insert(doc_id, path);
        Ok(())
    }

    fn take(&self, doc_id: u32) -> Result<PathBuf, RpcError> {
        self.0
            .lock()
            .map_err(|_| ErrorCode::Internal.error())?
            .remove(&doc_id)
            .ok_or_else(|| invalid("还没有选好优化保存的地方"))
    }
}

/// 命令 `choose_optimize_path`：先看文档能不能优化保存，再弹“另存为”，选好的地方记下来给 [`optimize_save`] 用，
/// 返回 `true`；用户取消返回 `false`。路径不交给界面。
pub(crate) async fn choose_optimize_path(
    app: AppHandle,
    window: WebviewWindow,
    doc_id: u32,
) -> Result<bool, RpcError> {
    let shell = app.state::<Shell>();
    let docs = shell.docs();
    let doc = open_document(&docs, doc_id)?;
    check_document(doc)?;
    let Some(file) = choose_target(&window, &shell, &docs, doc).await? else {
        return Ok(false);
    };
    shell.optimize_paths.choose(doc_id, file)?;
    Ok(true)
}

/// 命令 `optimize_save`：把文档优化后存到 [`choose_optimize_path`] 选好的地方（选过一次只能存一次）。返回任务编号
/// 和给用户看的文件名，进度和结果走 `job.*` 事件。
pub(crate) async fn optimize_save(
    app: AppHandle,
    engine: PathBuf,
    doc_id: u32,
) -> Result<OptimizeStarted, RpcError> {
    let shell = app.state::<Shell>();
    let file = shell.optimize_paths.take(doc_id)?;
    let docs = shell.docs();
    let doc = open_document(&docs, doc_id)?;
    // 选完到这里之间可能又打开了别的文件（拖进窗口），不能把它换掉
    check_location(&shell, &docs, &file, true)?;

    let (scratch, value) = printing::snapshot(&shell, |path| {
        let request = DocWriteCopyParams {
            doc_id,
            path: path.to_owned(),
        };
        let request = serde_json::to_value(request)
            .map_err(|_| ErrorCode::Internal.error_with("写副本的参数编不出来"))?;
        Ok((method::DOC_WRITE_COPY, request))
    })
    .await?;
    let copy: DocWriteCopyResult = serde_json::from_value(value).map_err(|e| {
        ErrorCode::Internal.error_with(format!("doc.writeCopy 的返回值看不懂：{e}"))
    })?;
    let before = size_before(doc, copy.bytes);
    let source = scratch.source();
    let spec = JobSpec::Optimize {
        source: source.to_string_lossy().into_owned(),
        file: file.to_string_lossy().into_owned(),
    };
    let name = file.file_name().map_or_else(
        || file.to_string_lossy().into_owned(),
        |name| name.to_string_lossy().into_owned(),
    );
    let result = JobResult::Optimized {
        scratch: scratch.release(),
        file,
        before,
    };
    let job_id = batch_job::launch(
        app.clone(),
        &engine,
        &spec,
        result,
        source,
        JobKind::Optimize,
    )?;
    Ok(OptimizeStarted { job_id, name })
}

fn open_document(docs: &[DocInfo], doc_id: u32) -> Result<&DocInfo, RpcError> {
    docs.iter()
        .find(|doc| doc.doc_id == doc_id)
        .ok_or_else(|| invalid("这份文档没有打开"))
}

/// 已签名的（完整重写会让签名失效）、加密的（读写层不解密）不做。引擎写副本时也会拦（`doc.writeCopy`）。
fn check_document(doc: &DocInfo) -> Result<(), RpcError> {
    if doc.signed == Some(true) {
        return Err(RpcError::new(
            ErrorCode::SignedFullSave,
            "已签名的文档不能优化保存：完整重写会让签名失效",
        ));
    }
    if doc.encrypted == Some(true) {
        return Err(RpcError::new(
            ErrorCode::Unsupported,
            "加密的文档不能优化保存",
        ));
    }
    Ok(())
}

/// 问存到哪里：弹“另存为”（默认名 `<文档名>-优化.pdf`，系统对话框自己会问要不要覆盖）；设了 [`OUTPUT_ENV`] 直接用
/// 它（测试用）。用户取消返回 `None`。
async fn choose_target(
    window: &WebviewWindow,
    shell: &Shell,
    docs: &[DocInfo],
    doc: &DocInfo,
) -> Result<Option<PathBuf>, RpcError> {
    let chosen = if let Some(path) = printing::output_override(std::env::var_os(OUTPUT_ENV)) {
        std::path::absolute(&path).map_err(|_| invalid("保存的位置不对"))?
    } else {
        let dialog = start_beside(rfd::AsyncFileDialog::new().set_parent(window), doc)
            .set_title("优化保存")
            .set_file_name(default_name(&doc.title))
            .add_filter("PDF 文档", &["pdf"]);
        let Some(file) = dialog.save_file().await else {
            return Ok(None);
        };
        file.path().to_path_buf()
    };
    let path = single_file(chosen, &["pdf"])?;
    check_location(shell, docs, &path, true)?;
    Ok(Some(path))
}

fn default_name(title: &str) -> String {
    format!("{}-优化.pdf", document_stem(title))
}

/// `job.done` 里“原来多大”：文档现在磁盘上那个文件的大小；草稿（用户还没有这个文件）和读不到时用完整重写出来的
/// `full`。
fn size_before(doc: &DocInfo, full: u64) -> u64 {
    if doc.draft == Some(true) {
        return full;
    }
    std::fs::metadata(&doc.path).map_or(full, |meta| meta.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(path: &str, draft: bool) -> DocInfo {
        DocInfo {
            doc_id: 1,
            path: path.to_owned(),
            title: "提单.pdf".to_owned(),
            version: 3,
            page_count: 1,
            page_width: 100.0,
            page_height: 100.0,
            unsaved: true,
            draft: draft.then_some(true),
            signed: None,
            encrypted: None,
        }
    }

    #[test]
    fn the_default_name_ends_with_optimized() {
        assert_eq!(default_name("提单.pdf"), "提单-优化.pdf");
        assert_eq!(default_name("??.PDF"), "未命名-优化.pdf");
    }

    #[test]
    fn signed_and_encrypted_documents_are_refused_before_asking_where() {
        let mut info = doc(r"D:\提单.pdf", false);
        assert!(check_document(&info).is_ok());
        info.signed = Some(true);
        let error = check_document(&info).unwrap_err();
        assert_eq!(error.code, ErrorCode::SignedFullSave.code());
        info = doc(r"D:\提单.pdf", false);
        info.encrypted = Some(true);
        let error = check_document(&info).unwrap_err();
        assert_eq!(error.code, ErrorCode::Unsupported.code());
        assert_eq!(error.message, "加密的文档不能优化保存");
    }

    #[test]
    fn a_chosen_place_is_used_once_and_the_last_choice_wins() {
        let chosen = ChosenPaths::default();
        assert!(chosen.take(1).is_err());
        chosen.choose(1, PathBuf::from("a.pdf")).unwrap();
        chosen.choose(2, PathBuf::from("b.pdf")).unwrap();
        chosen.choose(1, PathBuf::from("c.pdf")).unwrap();
        assert_eq!(chosen.take(1).unwrap(), PathBuf::from("c.pdf"));
        assert!(chosen.take(1).unwrap_err().message.contains("还没有选好"));
        assert_eq!(chosen.take(2).unwrap(), PathBuf::from("b.pdf"));
    }

    #[test]
    fn the_size_before_is_that_of_the_file_on_disk_except_for_drafts() {
        let dir = std::env::temp_dir().join(format!("magpdf-before-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("提单.pdf");
        std::fs::write(&file, b"12345").unwrap();
        let path = file.to_string_lossy();
        assert_eq!(size_before(&doc(&path, false), 99), 5);
        assert_eq!(size_before(&doc(&path, true), 99), 99);
        let gone = dir.join("没有.pdf");
        assert_eq!(size_before(&doc(&gone.to_string_lossy(), false), 99), 99);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
