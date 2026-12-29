//! 按表格批量生成（方案 11.7、《接口协议》6.12）在主进程这一侧：用户在这里的对话框里选表格文件，界面不经手
//! 路径，只拿编号。编号和路径只记在内存里，最多 [`KEPT`] 个，超过了忘掉最早的（界面拿着旧编号再用时请用户重新
//! 选）。检查、预览交给引擎，生成交给任务进程（[`crate::batch_job`]）。

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;

use magpdf_ipc::messages::{
    BatchTableCheckParams, BatchTableOptions, BatchTableResult, ErrorCode, RpcError, method,
};
use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::app::{Shell, engine_bin};
use crate::batch_job;
use crate::save_location::start_beside;

/// 测试时由这个环境变量指定要用的表格文件，不弹系统对话框。
pub(crate) const TABLE_FILE_ENV: &str = "MAGPDF_TABLE_FILE";
/// 最多记几个。
const KEPT: usize = 16;

/// 编号 → 表格文件。
#[derive(Debug, Default)]
pub(crate) struct TableFiles(Mutex<Chosen>);

#[derive(Debug, Default)]
struct Chosen {
    last: u32,
    /// 按最近一次选的先后。
    files: VecDeque<(u32, PathBuf)>,
}

impl TableFiles {
    /// 记下用户选的文件，返回它的编号。同一个文件再选一次还是原来的编号。
    pub(crate) fn remember(&self, path: PathBuf) -> Result<u32, RpcError> {
        let mut chosen = self.0.lock().map_err(|_| ErrorCode::Internal.error())?;
        let known = chosen.files.iter().position(|(_, known)| *known == path);
        let id = match known.and_then(|at| chosen.files.remove(at)) {
            Some((id, _)) => id,
            None => {
                chosen.last += 1;
                chosen.last
            }
        };
        chosen.files.push_back((id, path));
        while chosen.files.len() > KEPT {
            chosen.files.pop_front();
        }
        Ok(id)
    }

    /// 编号对应的文件；不认识（程序重启过、记的太多忘掉了）时报 5005，界面忘掉记着的表格，请用户重新选。
    pub(crate) fn path(&self, id: u32) -> Result<PathBuf, RpcError> {
        let chosen = self.0.lock().map_err(|_| ErrorCode::Internal.error())?;
        chosen
            .files
            .iter()
            .find(|(known, _)| *known == id)
            .map(|(_, path)| path.clone())
            .ok_or_else(|| ErrorCode::TableGone.error())
    }
}

/// 测试指定的表格文件（[`TABLE_FILE_ENV`]）。
fn override_file() -> Option<PathBuf> {
    std::env::var_os(TABLE_FILE_ENV)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

/// [`batch_table_pick`] 的结果。
#[derive(Debug, Serialize)]
pub(crate) struct PickedTable {
    table: u32,
    /// 文件名（不带目录），对话框里给用户看。
    name: String,
}

/// 弹“选择表格”对话框，返回这个文件的编号和文件名；取消返回 `null`。对话框从 `doc_id` 这份文档所在的目录开始；
/// 没给、或者它已经关了，从最后打开的那一份旁边开始。
#[tauri::command]
pub(crate) async fn batch_table_pick(
    window: WebviewWindow,
    shell: State<'_, Shell>,
    doc_id: Option<u32>,
) -> Result<Option<PickedTable>, RpcError> {
    let picked = match override_file() {
        Some(path) => Some(path),
        None => {
            let mut dialog = rfd::AsyncFileDialog::new()
                .set_title("选择表格")
                .add_filter("表格文件", &["xlsx", "xlsm", "xls", "csv", "tsv", "txt"])
                .add_filter("全部文件", &["*"])
                .set_parent(&window);
            let docs = shell.docs();
            let current = doc_id.and_then(|id| docs.iter().find(|doc| doc.doc_id == id));
            if let Some(doc) = current.or(docs.last()) {
                dialog = start_beside(dialog, doc);
            }
            dialog
                .pick_file()
                .await
                .map(|file| file.path().to_path_buf())
        }
    };
    let Some(path) = picked else {
        return Ok(None);
    };
    magpdf_diag::scrub::note_private_path(&path);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let table = shell.tables.remember(path)?;
    Ok(Some(PickedTable { table, name }))
}

/// 按表格检查和预览（`batch.checkTable`）。`table` 是 [`batch_table_pick`] 给的编号。
#[tauri::command]
pub(crate) async fn batch_table_check(
    shell: State<'_, Shell>,
    doc_id: u32,
    table: u32,
    options: BatchTableOptions,
) -> Result<BatchTableResult, RpcError> {
    let params = BatchTableCheckParams {
        doc_id,
        table: shell.tables.path(table)?.to_string_lossy().into_owned(),
        options,
    };
    let value = shell
        .supervisor
        .request(
            method::BATCH_CHECK_TABLE,
            serde_json::to_value(params).map_err(|_| ErrorCode::Internal.error())?,
        )
        .await?;
    serde_json::from_value(value).map_err(|_| ErrorCode::Internal.error())
}

/// 按表格批量生成：检查不通过时报错；通过了起任务进程，返回任务编号，进度和结果走 `job.*` 事件。
#[tauri::command]
pub(crate) async fn batch_table(
    app: AppHandle,
    doc_id: u32,
    table: u32,
    options: BatchTableOptions,
) -> Result<u32, RpcError> {
    let path = app.state::<Shell>().tables.path(table)?;
    let engine =
        engine_bin().map_err(|error| ErrorCode::Internal.error_with(format!("{error:#}")))?;
    batch_job::start_table_batch(app, engine, doc_id, path, options).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chosen_tables_are_found_by_number_and_the_oldest_are_forgotten() {
        let tables = TableFiles::default();
        let first = tables.remember(PathBuf::from("a.xlsx")).unwrap();
        let second = tables.remember(PathBuf::from("b.csv")).unwrap();
        assert_ne!(first, second);
        assert_eq!(tables.path(first).unwrap(), PathBuf::from("a.xlsx"));
        assert_eq!(tables.path(second).unwrap(), PathBuf::from("b.csv"));
        let unknown = tables.path(second + 1).unwrap_err();
        assert_eq!(unknown.code, ErrorCode::TableGone.code());
        assert_eq!(unknown.message, "请重新选择表格");

        // 再选一次 a：编号不变，之后忘掉的是 b
        assert_eq!(tables.remember(PathBuf::from("a.xlsx")).unwrap(), first);
        for index in 0..KEPT - 1 {
            tables
                .remember(PathBuf::from(format!("{index}.csv")))
                .unwrap();
        }
        assert!(tables.path(first).is_ok());
        assert!(tables.path(second).is_err());
    }
}
