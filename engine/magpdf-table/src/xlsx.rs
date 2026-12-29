//! xlsx、xlsm：用 calamine 一格一格地读，不把整张表铺开。读之前先过一遍 [`package`]。

use std::collections::HashMap;
use std::io::Cursor;

use calamine::{CellErrorType, DataRef, ExcelDateTime, Reader, Xlsx, XlsxError};

use crate::grid::Collector;
use crate::merges::Rect;
use crate::value::{self, Value};
use crate::{Format, HeaderChoice, Table, TableError, candidates, damaged, listed_sheets, package};

pub(crate) fn read(
    bytes: &[u8],
    sheet: Option<&str>,
    header: HeaderChoice<'_>,
) -> Result<Table, TableError> {
    let mut package = package::inspect(bytes)?;
    // 指定了工作表的话，读共享字符串之前就能知道是不是太大
    if let Some(name) = sheet {
        package.check_size(name)?;
    }
    let mut workbook: Xlsx<Cursor<&[u8]>> = Xlsx::new(Cursor::new(bytes)).map_err(failed)?;
    let listed = listed_sheets(workbook.sheets_metadata());
    let date1904 = workbook.has_1904_epoch();
    // 没指定工作表时一个个试。很多个工作表可以指向同一个大部件，试过的加起来也有上限
    let mut tried = 0u64;
    for name in candidates(&listed, sheet)? {
        package.check_sheet(name)?;
        tried = tried.saturating_add(package.sheet_size(name));
        if tried > package::SHEET_MAX {
            return Err(TableError::TooLarge);
        }
        let merges = workbook
            .merge_cells_by_sheet_name(name)
            .map_err(failed)?
            .into_iter()
            .map(|merge| Rect::new(merge.start, merge.end))
            .collect();
        let mut collector = Collector::new(merges, header)?;
        read_cells(&mut workbook, name, date1904, &mut collector)?;
        match collector.finish() {
            // 没指定工作表时，空的跳过
            Err(TableError::Empty) if sheet.is_none() => {}
            result => {
                return result
                    .map(|read| Table::new(Format::Xlsx, listed.clone(), name.clone(), read));
            }
        }
    }
    Err(TableError::Empty)
}

fn failed(error: XlsxError) -> TableError {
    match error {
        XlsxError::Password => TableError::Password,
        _ => damaged("里面的内容不对，读不出来"),
    }
}

fn read_cells(
    workbook: &mut Xlsx<Cursor<&[u8]>>,
    name: &str,
    date1904: bool,
    collector: &mut Collector,
) -> Result<(), TableError> {
    let mut cells = workbook.worksheet_cells_reader(name).map_err(failed)?;
    // 长的共享字符串只换一次字：它可以被很多格子引用
    let mut long_texts: HashMap<*const u8, Value> = HashMap::new();
    while let Some((cell, style)) = cells.next_cell_with_style_id().map_err(failed)? {
        let (row, col) = cell.get_position();
        if collector.covered(row, col) {
            continue;
        }
        let value = match cell.get_value() {
            DataRef::Empty => continue,
            DataRef::Int(i) => value::integer(*i),
            DataRef::Float(x) => value::number(*x),
            DataRef::String(text) => value::text(text),
            DataRef::SharedString(text) if text.len() <= 256 => value::text(text),
            DataRef::SharedString(text) => long_texts
                .entry(text.as_ptr())
                .or_insert_with(|| value::text(text))
                .clone(),
            DataRef::Bool(b) => value::boolean(*b),
            DataRef::DateTime(when) => {
                let format = cells
                    .styles()
                    .get(style)
                    .and_then(|style| style.number_format.as_ref())
                    .map(|format| format.format_code.as_str());
                date_cell(when, date1904, format)
            }
            DataRef::DateTimeIso(text) | DataRef::DurationIso(text) => value::iso_datetime(text),
            DataRef::Error(error) => value::error(&error_code(error)),
        };
        if !collector.push(row, col, value)? {
            break;
        }
    }
    Ok(())
}

/// calamine 认成日期时间的数。格式串其实是数（`G/通用格式`、带单位）的改回数。
fn date_cell(when: &ExcelDateTime, date1904: bool, format: Option<&str>) -> Value {
    let serial = when.as_f64();
    if format.is_some_and(value::is_number_format) {
        value::number(serial)
    } else if when.is_duration() {
        value::duration(serial)
    } else {
        value::datetime(serial, date1904)
    }
}

/// 错误值在 Excel 里的写法。
pub(crate) fn error_code(error: &CellErrorType) -> String {
    match error {
        CellErrorType::GettingData => "#GETTING_DATA".to_string(),
        other => other.to_string(),
    }
}
