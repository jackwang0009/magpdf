//! 按表格批量生成读表格（《接口协议》6.12）：读文件和解析放在阻塞线程里做，不占 PDFium 线程；记着最近读的一份，
//! 只改选项时不重读，文件变了（大小、修改时间）重读。没说表头在第几行时照模板写的列名找表头
//! （[`magpdf_table::read_for`]），模板的列名变了也重读。同一时间只读一份，后来的等着：恶意的表格读到拒绝之前可能
//! 占几百 MB（`magpdf_table` 的上限）。
//!
//! 日志里不写表格的内容、文件名、路径（《工程规范》第 4 节）：这里不记日志，错误的说法里也不带。

use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;

use magpdf_engine::batch::TemplateColumns;
use magpdf_ipc::messages::{ErrorCode, RpcError};
use magpdf_table::{FILE_MAX_BYTES, Table, TableError};
use tokio::sync::Mutex;

/// 最近读的一份表格。
#[derive(Debug, Default)]
pub struct TableCache(Mutex<Option<Cached>>);

/// 读出来的表格和读它时的条件。
#[derive(Debug, Clone)]
struct Cached {
    path: String,
    length: u64,
    modified: Option<SystemTime>,
    /// 读的时候要的工作表、表头行，找表头用的列名（指定了表头行时是空的）。
    sheet: Option<String>,
    header_row: Option<u32>,
    columns: TemplateColumns,
    table: Arc<Table>,
}

impl Cached {
    /// 这一次要读的和记着的是不是同一份：要的工作表、表头行和上次一样，或者正是上次读出来的那个；表头要自己找时，
    /// 记着的那一份也得是照同一组列名找的。
    fn answers(&self, request: &Request, length: u64, modified: Option<SystemTime>) -> bool {
        self.path == request.path
            && self.length == length
            && self.modified == modified
            && (request.sheet == self.sheet || request.sheet.as_ref() == Some(&self.table.sheet))
            && match request.header_row {
                None => self.header_row.is_none() && self.columns == request.columns,
                Some(row) => self.header_row == Some(row) || self.table.header_row == row,
            }
    }
}

/// 要读哪一份。
#[derive(Debug, Clone)]
struct Request {
    path: String,
    sheet: Option<String>,
    header_row: Option<u32>,
    /// 表头要自己找时模板里写的列名。
    columns: TemplateColumns,
}

impl TableCache {
    /// 读表格文件的一个工作表。`header_row` 没给时照 `columns`（模板里写的列名）找表头；`fresh` 时不用记着的那一份
    /// （生成前要重新读）。
    pub async fn read(
        &self,
        path: &str,
        sheet: Option<&str>,
        header_row: Option<u32>,
        columns: &TemplateColumns,
        fresh: bool,
    ) -> Result<Arc<Table>, RpcError> {
        let request = Request {
            path: path.to_owned(),
            sheet: sheet.map(str::to_owned),
            header_row,
            columns: if header_row.is_some() {
                TemplateColumns::default()
            } else {
                columns.clone()
            },
        };
        let mut cached = self.0.lock().await;
        let previous = if fresh { None } else { cached.clone() };
        let read = tokio::task::spawn_blocking(move || load(previous, request))
            .await
            .map_err(|_| ErrorCode::Internal.error_with("读表格的线程出错了"))?;
        match read {
            Ok(read) => {
                let table = Arc::clone(&read.table);
                *cached = Some(read);
                Ok(table)
            }
            Err(error) => {
                *cached = None;
                Err(error)
            }
        }
    }
}

/// 在阻塞线程里：文件没变、条件对得上就用记着的那一份，否则读。
fn load(previous: Option<Cached>, request: Request) -> Result<Cached, RpcError> {
    let path = Path::new(&request.path);
    let metadata = std::fs::metadata(path).map_err(|error| open_error(&error))?;
    let (length, modified) = (metadata.len(), metadata.modified().ok());
    if let Some(previous) = previous
        && previous.answers(&request, length, modified)
    {
        return Ok(previous);
    }
    let too_large = || table_error(&TableError::TooLarge);
    if length > FILE_MAX_BYTES as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| {
            // 读的时候文件还在变长也不多读
            file.take(FILE_MAX_BYTES as u64 + 1).read_to_end(&mut bytes)
        })
        .map_err(|error| open_error(&error))?;
    let sheet = request.sheet.as_deref();
    let table = match request.header_row {
        None if !request.columns.is_empty() => {
            magpdf_table::read_for(&bytes, sheet, &|name| request.columns.contains(name))
        }
        header_row => magpdf_table::read(&bytes, sheet, header_row),
    }
    .map_err(|error| table_error(&error))?;
    // 只记多少列、多少行：内容、表名、文件名都不进日志
    tracing::debug!(
        columns = table.columns.len(),
        rows = table.rows.len(),
        "读了一份表格"
    );
    Ok(Cached {
        path: request.path,
        length,
        modified,
        sheet: request.sheet,
        header_row: request.header_row,
        columns: request.columns,
        table: Arc::new(table),
    })
}

/// 读不了的表格：说法照 [`TableError`]。
fn table_error(error: &TableError) -> RpcError {
    RpcError::new(ErrorCode::TableUnreadable, error.to_string())
}

/// 打不开文件：不在了和打不开分开说。
fn open_error(error: &std::io::Error) -> RpcError {
    if error.kind() == std::io::ErrorKind::NotFound {
        RpcError::new(ErrorCode::FileNotFound, "表格文件找不到了，请重新选择")
    } else {
        RpcError::new(
            ErrorCode::TableUnreadable,
            "表格文件打不开，可能被别的程序占着",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("magpdf-table-cache-{}-{name}", std::process::id()))
    }

    #[tokio::test]
    async fn the_last_table_is_kept_until_the_file_changes() {
        let path = temp("a.csv");
        std::fs::write(&path, "PO号,箱号\nP-1,CT1\n").unwrap();
        let text = path.to_str().unwrap();
        let cache = TableCache::default();
        let none = TemplateColumns::default();
        let first = cache.read(text, None, None, &none, false).await.unwrap();
        // 不给和给了读出来的那个都认
        let again = cache
            .read(text, Some(&first.sheet), Some(1), &none, false)
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&first, &again), "条件一样不重读");
        let fresh = cache.read(text, None, None, &none, true).await.unwrap();
        assert!(!Arc::ptr_eq(&first, &fresh), "生成前重读");
        let other_header = cache.read(text, None, Some(2), &none, false).await.unwrap();
        assert_eq!(other_header.header_row, 2);

        std::fs::write(&path, "PO号,箱号\nP-1,CT1\nP-2,CT2\n").unwrap();
        let changed = cache.read(text, None, None, &none, false).await.unwrap();
        assert_eq!(changed.rows.len(), 2);
        std::fs::remove_file(&path).unwrap();
        let gone = cache
            .read(text, None, None, &none, false)
            .await
            .unwrap_err();
        assert_eq!(gone.code, ErrorCode::FileNotFound.code());
        assert_eq!(gone.message, "表格文件找不到了，请重新选择");
    }

    #[tokio::test]
    async fn the_header_row_is_found_by_the_template_columns_and_found_again_when_they_change() {
        let path = temp("h.csv");
        std::fs::write(
            &path,
            "Shipper:,ABC,Invoice No.:,INV-1\nPO号,箱号,件数,备注\nP-1,CT1,5,x\n",
        )
        .unwrap();
        let text = path.to_str().unwrap();
        let cache = TableCache::default();
        let data = TemplateColumns::new(["PO号", "箱号"]);
        let first = cache.read(text, None, None, &data, false).await.unwrap();
        assert_eq!(first.header_row, 2);
        let again = cache.read(text, None, None, &data, false).await.unwrap();
        assert!(Arc::ptr_eq(&first, &again), "列名一样不重读");
        // 指定的正是找到的那一行：不重读
        let given = cache.read(text, None, Some(2), &data, false).await.unwrap();
        assert!(Arc::ptr_eq(&first, &given));
        let info = TemplateColumns::new(["invoice no.:", "ABC"]);
        let other = cache.read(text, None, None, &info, false).await.unwrap();
        assert!(!Arc::ptr_eq(&first, &other), "列名变了重新找表头");
        assert_eq!(other.header_row, 1);
        // 一个列名都没写：照没指定表头行的读法（最宽那一块里第一个够宽的行）
        let plain = cache
            .read(text, None, None, &TemplateColumns::default(), false)
            .await
            .unwrap();
        assert!(!Arc::ptr_eq(&other, &plain));
        assert_eq!(plain.header_row, 1);
        std::fs::remove_file(&path).unwrap();
    }

    #[tokio::test]
    async fn files_that_cannot_be_read_say_why_without_the_path() {
        let path = temp("b.xlsx");
        std::fs::write(&path, b"PK\x03\x04garbage").unwrap();
        let cache = TableCache::default();
        let none = TemplateColumns::default();
        let error = cache
            .read(path.to_str().unwrap(), None, None, &none, false)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::TableUnreadable.code());
        assert!(
            !error.message.contains("magpdf-table-cache"),
            "{}",
            error.message
        );
        std::fs::remove_file(&path).unwrap();
        // 别的程序独占着：打不开
        let locked = temp("c.csv");
        std::fs::write(&locked, "a,b\n1,2\n").unwrap();
        let holder = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&locked)
                .unwrap()
        };
        let error = cache
            .read(locked.to_str().unwrap(), None, None, &none, false)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::TableUnreadable.code());
        assert_eq!(error.message, "表格文件打不开，可能被别的程序占着");
        drop(holder);
        std::fs::remove_file(&locked).unwrap();
    }
}
