//! xls：认出 OLE 文件里装的是什么；工作簿流过一遍 [`biff`](crate::biff)（去掉 calamine 会放大内存和时间的部分），
//! 装回一个只有它的 OLE 容器，再交给 calamine。

use std::io::{Cursor, Read, Write};

use calamine::{Data, Reader, Xls, XlsError, XlsOptions};
use cfb::CompoundFile;

use crate::biff::{self, Cells, Workbook};
use crate::grid::Collector;
use crate::value::{self, Value};
use crate::xlsx::error_code;
use crate::{
    FILE_MAX_BYTES, Format, HeaderChoice, Table, TableError, candidates, damaged, listed_sheets,
};

/// 没指定工作表时一个个试。很多个工作表可以指向同一大段记录，每试一个又要把共享字符串读一遍，
/// 加起来最多处理这么多字节。
const TRIED_MAX: usize = 8 * FILE_MAX_BYTES;

pub(crate) fn read(
    bytes: &[u8],
    sheet: Option<&str>,
    header: HeaderChoice<'_>,
) -> Result<Table, TableError> {
    let stream = workbook_stream(bytes)?;
    let workbook = Workbook::scan(&stream)?;
    // 先不带格子打开一次，拿工作表的名字
    let names_only = open(&workbook.rebuild(None)?)?;
    let metadata = names_only.sheets_metadata();
    if metadata.len() != workbook.sheet_count() {
        return Err(unreadable());
    }
    let listed = listed_sheets(metadata);
    let mut tried = 0usize;
    for name in candidates(&listed, sheet)? {
        // 正常文件里名字不重复；重复时读头一个，calamine 按名字找到的是最后一个
        let named = |index: &usize| metadata[*index].name == *name;
        let mut indices = 0..metadata.len();
        let first = indices.clone().find(named).ok_or_else(unreadable)?;
        let last = indices.rfind(named).ok_or_else(unreadable)?;

        let cells = workbook.cells(first, header.row)?;
        tried = tried.saturating_add(cells.scanned);
        // 一个格子记录都没有的就是空的，不用打开
        if cells.is_empty() && sheet.is_none() {
            if tried > TRIED_MAX {
                return Err(TableError::TooLarge);
            }
            continue;
        }
        let rebuilt = workbook.rebuild(Some((last, &cells)))?;
        tried = tried.saturating_add(rebuilt.len());
        if tried > TRIED_MAX && sheet.is_none() {
            return Err(TableError::TooLarge);
        }
        let mut xls = open(&rebuilt)?;
        let mut collector = Collector::new(cells.merges.clone(), header)?;
        read_cells(&mut xls, name, &cells, &mut collector)?;
        match collector.finish() {
            Err(TableError::Empty) if sheet.is_none() => {}
            result => {
                return result
                    .map(|read| Table::new(Format::Xls, listed.clone(), name.clone(), read));
            }
        }
    }
    Err(TableError::Empty)
}

fn unreadable() -> TableError {
    damaged("里面的内容不对，读不出来")
}

fn failed(error: XlsError) -> TableError {
    match error {
        XlsError::Password => TableError::Password,
        XlsError::CellLimitExceeded { .. } => TableError::TooLarge,
        _ => unreadable(),
    }
}

/// 取出工作簿流；不是 Excel 的 OLE 文件说是什么。
fn workbook_stream(bytes: &[u8]) -> Result<Vec<u8>, TableError> {
    let mut file = CompoundFile::open(Cursor::new(bytes)).map_err(|_| unreadable())?;
    // 加了密的 xlsx 装在 OLE 里
    if file.exists("/EncryptedPackage") {
        return Err(TableError::Password);
    }
    let Some(path) = ["/Workbook", "/Book"]
        .into_iter()
        .find(|path| file.is_stream(path))
    else {
        let kind = if file.is_stream("/WordDocument") {
            "这是 Word 文档"
        } else if file.is_stream("/PowerPoint Document") {
            "这是 PowerPoint 演示文稿"
        } else if file.exists("/__properties_version1.0") {
            "这是 Outlook 邮件"
        } else {
            "不是 Excel 表格"
        };
        return Err(TableError::Unsupported(kind.to_string()));
    };
    let mut stream = Vec::new();
    file.open_stream(path)
        .and_then(|mut file| file.read_to_end(&mut stream))
        .map_err(|_| unreadable())?;
    Ok(stream)
}

fn container(stream: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut file = CompoundFile::create(Cursor::new(Vec::with_capacity(stream.len() + 8192)))?;
    let mut workbook = file.create_stream("/Workbook")?;
    workbook.write_all(stream)?;
    workbook.flush()?;
    drop(workbook);
    file.flush()?;
    Ok(file.into_inner().into_inner())
}

fn open(stream: &[u8]) -> Result<Xls<Cursor<Vec<u8>>>, TableError> {
    let container = container(stream).map_err(|_| unreadable())?;
    let mut options = XlsOptions::default();
    options.max_cells = biff::CELLS_MAX;
    Xls::new_with_options(Cursor::new(container), options).map_err(failed)
}

fn read_cells(
    xls: &mut Xls<Cursor<Vec<u8>>>,
    name: &str,
    cells: &Cells,
    collector: &mut Collector,
) -> Result<(), TableError> {
    let date1904 = xls.has_1904_epoch();
    let range = xls.worksheet_range(name).map_err(failed)?;
    let Some((top, left)) = range.start() else {
        return Ok(());
    };
    for (row, col, data) in range.used_cells() {
        // 压紧以后的行号、列号换回原来的
        let (Some(&row), Some(&col)) = (
            cells.rows.get(top as usize + row),
            cells.cols.get(left as usize + col),
        ) else {
            return Err(unreadable());
        };
        let (row, col) = (u32::from(row), u32::from(col));
        if collector.covered(row, col) {
            continue;
        }
        if !collector.push(row, col, cell(data, date1904))? {
            break;
        }
    }
    Ok(())
}

fn cell(data: &Data, date1904: bool) -> Value {
    match data {
        Data::Empty => Value::default(),
        Data::Int(i) => value::integer(*i),
        Data::Float(x) => value::number(*x),
        Data::String(text) => value::text(text),
        Data::Bool(b) => value::boolean(*b),
        Data::DateTime(when) if when.is_duration() => value::duration(when.as_f64()),
        Data::DateTime(when) => value::datetime(when.as_f64(), date1904),
        Data::DateTimeIso(text) | Data::DurationIso(text) => value::iso_datetime(text),
        Data::Error(error) => value::error(&error_code(error)),
    }
}
