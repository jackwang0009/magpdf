//! 分隔符文本（csv、tsv）：认编码和分隔符，按 RFC 4180 读。里面每一格都是文字，不做数字、日期的换算。

use std::borrow::Cow;

use encoding_rs::{GB18030, UTF_8, UTF_16BE, UTF_16LE};

use crate::grid::Collector;
use crate::value::{self, Value};
use crate::{Format, HeaderChoice, Table, TableError, damaged};

/// 认分隔符时看前几条记录。
const SAMPLE_RECORDS: usize = 20;
/// 认分隔符时最多看多少个字节。
const SAMPLE_BYTES: usize = 1 << 20;
/// 一条记录里分隔符多到这样只能是乱写的（Excel 最多 16384 列）。
const RECORD_DELIMITERS_MAX: usize = 1 << 20;

pub(crate) fn read(
    bytes: &[u8],
    sheet: Option<&str>,
    header: HeaderChoice<'_>,
) -> Result<Table, TableError> {
    let text = decode(bytes)?;
    // 分隔符文本只有一个没有名字的工作表
    if let Some(name) = sheet
        && !name.is_empty()
    {
        return Err(TableError::NoSuchSheet(name.to_string()));
    }
    let delimiter = delimiter(&text);
    if crowded(text.as_bytes(), delimiter) {
        return Err(damaged("有一行里的分隔符太多"));
    }
    let mut collector = Collector::new(Vec::new(), header)?;
    read_records(&text, delimiter, &mut collector)?;
    let mut table = Table::new(
        Format::Text,
        vec![String::new()],
        String::new(),
        collector.finish()?,
    );
    table.garbled = text.contains('\u{FFFD}');
    Ok(table)
}

/// 有 BOM 照 BOM；没有的，是合法的 UTF-8 就按 UTF-8，不是按 GB18030（中文 Windows 的 Excel 存 csv 用 GBK）。
fn decode(bytes: &[u8]) -> Result<Cow<'_, str>, TableError> {
    let not_table = || TableError::Unsupported("不是表格文件".to_string());
    let text = if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        UTF_8.decode_without_bom_handling(rest).0
    } else if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        UTF_16LE.decode_without_bom_handling(rest).0
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        UTF_16BE.decode_without_bom_handling(rest).0
    } else if bytes.starts_with(b"%PDF-") {
        return Err(TableError::Unsupported("这是 PDF 文件".to_string()));
    } else if bytes.contains(&0) {
        return Err(not_table());
    } else {
        match std::str::from_utf8(bytes) {
            Ok(text) => Cow::Borrowed(text),
            Err(_) => GB18030.decode_without_bom_handling(bytes).0,
        }
    };
    if text.contains('\0') {
        return Err(not_table());
    }
    // 有些系统导出的“xls”其实是网页或 XML，按分隔符文本读出来是一堆标记
    let start: String = text
        .chars()
        .skip_while(|&c| value::is_blank(c))
        .take(9)
        .collect::<String>()
        .to_ascii_lowercase();
    if ["<?xml", "<!doctype", "<html", "<table", "<?mso"]
        .iter()
        .any(|tag| start.starts_with(tag))
    {
        return Err(TableError::Unsupported("网页或 XML 格式的表格".to_string()));
    }
    Ok(text)
}

fn reader(text: &str, delimiter: u8) -> csv::Reader<&[u8]> {
    csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter)
        .from_reader(text.as_bytes())
}

/// 在制表符、分号、逗号里挑：前几条记录里每条个数一样又不是 0 的优先；都不是就挑个数最多的；都没有就是一列。
/// 引号里面的不算。
fn delimiter(text: &str) -> u8 {
    let mut end = text.len().min(SAMPLE_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    // (每条一样多, 一共多少个)；一样好的按列出的先后
    let mut best: Option<(u8, (bool, usize))> = None;
    for &candidate in b"\t;," {
        let mut reader = reader(&text[..end], candidate);
        let mut record = csv::ByteRecord::new();
        let mut counts = Vec::new();
        while counts.len() < SAMPLE_RECORDS
            && matches!(reader.read_byte_record(&mut record), Ok(true))
        {
            counts.push(record.len().saturating_sub(1));
        }
        let total: usize = counts.iter().sum();
        if total == 0 {
            continue;
        }
        let even = counts.iter().all(|&count| count == counts[0]);
        if best.is_none_or(|(_, score)| (even, total) > score) {
            best = Some((candidate, (even, total)));
        }
    }
    best.map_or(b',', |(delimiter, _)| delimiter)
}

/// 有没有一条记录的分隔符多过上限：csv 库要把整条记录攒起来（每一格记一个位置），放任它要占几百 MB。
/// 引号照它的读法：只有紧跟在分隔符、换行后面的引号开引号字段。
fn crowded(text: &[u8], delimiter: u8) -> bool {
    #[derive(Clone, Copy)]
    enum At {
        FieldStart,
        Plain,
        Quoted,
        QuoteSeen,
    }
    let mut at = At::FieldStart;
    let mut delimiters = 0usize;
    for &byte in text {
        at = match (at, byte) {
            (At::Quoted, b'"') => At::QuoteSeen,
            (At::Quoted, _) => At::Quoted,
            (At::FieldStart | At::QuoteSeen, b'"') => At::Quoted,
            (_, b'\r' | b'\n') => {
                delimiters = 0;
                At::FieldStart
            }
            _ if byte == delimiter => {
                delimiters += 1;
                if delimiters > RECORD_DELIMITERS_MAX {
                    return true;
                }
                At::FieldStart
            }
            _ => At::Plain,
        };
    }
    false
}

fn read_records(text: &str, delimiter: u8, collector: &mut Collector) -> Result<(), TableError> {
    let mut reader = reader(text, delimiter);
    let mut record = csv::ByteRecord::new();
    let mut number = 0u32;
    loop {
        let before = reader.position().byte() as usize;
        if !reader
            .read_byte_record(&mut record)
            .map_err(|_| damaged("内容读不出来"))?
        {
            return Ok(());
        }
        // 空行也算一行（和电子表格里看到的行号一致）；csv 库会跳过它们，这里数回来
        number = number
            .saturating_add(1)
            .saturating_add(blank_lines(text.as_bytes(), before));
        for (col, field) in record.iter().enumerate() {
            let value = cell(&String::from_utf8_lossy(field));
            if !collector.push(number - 1, col as u32, value)? {
                return Ok(());
            }
        }
    }
}

/// 从 `at` 起到下一条记录开头之间空了几行。
fn blank_lines(text: &[u8], mut at: usize) -> u32 {
    // 上一条记录的 CRLF 可能只读掉了 CR
    if at > 0 && text.get(at - 1) == Some(&b'\r') && text.get(at) == Some(&b'\n') {
        at += 1;
    }
    let mut lines = 0;
    while let Some(&byte @ (b'\r' | b'\n')) = text.get(at) {
        at += 1;
        if byte == b'\r' && text.get(at) == Some(&b'\n') {
            at += 1;
        }
        lines += 1;
    }
    lines
}

/// 一格。Excel 里防止长编号变成数的写法 `="00123"` 取里面的字。
fn cell(raw: &str) -> Value {
    let trimmed = raw.trim_matches(value::is_blank);
    if let Some(inner) = trimmed
        .strip_prefix("=\"")
        .and_then(|rest| rest.strip_suffix('"'))
        && !inner.replace("\"\"", "").contains('"')
    {
        return value::text(&inner.replace("\"\"", "\""));
    }
    value::text(trimmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_delimiter_is_the_one_every_record_has_the_same_number_of() {
        assert_eq!(delimiter("a,b,c\n1,2,3\n"), b',');
        assert_eq!(delimiter("a;b;c\n1,5;2;3\n"), b';');
        assert_eq!(delimiter("a\tb\n1,000\t2,000\n"), b'\t');
        assert_eq!(delimiter("\"a;b;c\",d\n1,2\n"), b',');
        // 有标题行时个数不一样：挑最多的
        assert_eq!(delimiter("出货清单\n品名;数量;备注, 说明\nA;1;x\n"), b';');
        assert_eq!(delimiter("只有一列\n第二行\n"), b',');
        assert_eq!(delimiter(""), b',');
    }

    #[test]
    fn a_record_joined_by_quoted_line_breaks_is_counted_as_one() {
        let many = ",".repeat(RECORD_DELIMITERS_MAX / 2 + 1);
        assert!(!crowded(format!("{many}\n{many}\n").as_bytes(), b','));
        assert!(crowded(format!("{many}\"\n\"{many}").as_bytes(), b','));
        // 字中间的引号（寸）是普通字
        assert!(!crowded(format!("12\"{many}\n{many}").as_bytes(), b','));
        // 引号里的分隔符不算
        assert!(!crowded(format!("\"{many}{many}\"").as_bytes(), b','));
    }

    #[test]
    fn blank_lines_are_counted_in_record_numbers() {
        assert_eq!(blank_lines(b"a\nb\n", 2), 0);
        assert_eq!(blank_lines(b"a\n\n\nb\n", 2), 2);
        assert_eq!(blank_lines(b"a\r\nb", 2), 0);
        assert_eq!(blank_lines(b"a\r\n\r\nb", 2), 1);
        assert_eq!(blank_lines(b"a\r\n\r\nb", 3), 1);
        assert_eq!(blank_lines(b"\n\na", 0), 2);
    }
}
