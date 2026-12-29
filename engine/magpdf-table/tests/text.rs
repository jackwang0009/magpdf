//! 分隔符文本（csv、tsv）。

// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::{flags, letters, names, rows};
use magpdf_table::{
    CELL_MAX_CHARS, CellFlag, FILE_MAX_BYTES, Format, ROWS_MAX, Table, TableError, read,
};

fn text(content: &str) -> Table {
    read(content.as_bytes(), None, None).unwrap()
}

fn refused(bytes: &[u8], kind: &str) {
    assert_eq!(
        read(bytes, None, None),
        Err(TableError::Unsupported(kind.into()))
    );
}

#[test]
fn utf8_with_or_without_a_bom_utf16_and_gbk_are_recognized() {
    let content = "品名,数量\n甲,1\n";
    let utf16 = |big: bool| {
        let mut bytes = if big {
            vec![0xFE, 0xFF]
        } else {
            vec![0xFF, 0xFE]
        };
        for unit in content.encode_utf16() {
            bytes.extend(if big {
                unit.to_be_bytes()
            } else {
                unit.to_le_bytes()
            });
        }
        bytes
    };
    let (gbk, _, _) = encoding_rs::GB18030.encode(content);
    for bytes in [
        content.as_bytes().to_vec(),
        format!("\u{FEFF}{content}").into_bytes(),
        utf16(false),
        utf16(true),
        gbk.into_owned(),
    ] {
        let table = read(&bytes, None, None).unwrap();
        assert_eq!(table.format, Format::Text);
        assert_eq!(names(&table), ["品名", "数量"]);
        assert_eq!(rows(&table), [(2, vec!["甲", "1"])]);
        assert!(!table.garbled);
    }
}

#[test]
fn unrecognized_bytes_mark_the_table_as_garbled() {
    for bytes in [&b"\xEF\xBB\xBFa,b\n\xB0\xA1,1\n"[..], &b"a,b\n\xFF,1\n"[..]] {
        let table = read(bytes, None, None).unwrap();
        assert!(table.garbled, "{bytes:?}");
        assert_eq!(table.rows.len(), 1);
    }
}

#[test]
fn the_delimiter_is_a_comma_semicolon_or_tab() {
    for content in [
        "品名,数量,备注\n甲,1,\"a;b\tc\"\n",
        "品名;数量;备注\n甲;1;a,b\tc\n",
        "品名\t数量\t备注\n甲\t1\ta,b;c\n",
    ] {
        let table = text(content);
        assert_eq!(names(&table), ["品名", "数量", "备注"], "{content}");
        assert_eq!(table.rows[0].cells[0], "甲");
        assert_eq!(table.rows[0].cells[1], "1");
    }
    let table = text("只有一列\nx y\n");
    assert_eq!(names(&table), ["只有一列"]);
    assert_eq!(rows(&table), [(2, vec!["x y"])]);
}

#[test]
fn quotes_follow_rfc_4180() {
    let table = text("a,b,c\n\"x,\"\"y\"\"\",\"多\r\n行\",半\"引号\n\"没结束");
    assert_eq!(
        rows(&table),
        [
            (2, vec!["x,\"y\"", "多\n行", "半\"引号"]),
            (3, vec!["没结束", "", ""]),
        ]
    );
}

#[test]
fn short_rows_are_padded_and_long_rows_add_columns() {
    let table = text("a,b,c\n1\n2,3,4,5\n");
    assert_eq!(names(&table), ["a", "b", "c", ""]);
    assert_eq!(letters(&table), ["A", "B", "C", "D"]);
    assert_eq!(
        rows(&table),
        [(2, vec!["1", "", "", ""]), (3, vec!["2", "3", "4", "5"])]
    );
}

#[test]
fn text_that_looks_like_a_formula_keeps_its_leading_zeros() {
    let table = text(
        "a,b,c,d,e\n=\"00123\",\"=\"\"00456\"\"\",\"=\"\"a\"\"\"\"b\"\"\",=1+1,\"=\"\"x\"\"&\"\"y\"\"\"\n",
    );
    assert_eq!(
        rows(&table),
        [(2, vec!["00123", "00456", "a\"b", "=1+1", "=\"x\"&\"y\""])]
    );
}

#[test]
fn every_cell_is_text() {
    let table = text("a,b,c,d\n1.50,00123,2026-01-01,  \u{3000}两头空白\u{00A0} \n");
    assert_eq!(
        rows(&table),
        [(2, vec!["1.50", "00123", "2026-01-01", "两头空白"])]
    );
    assert!(flags(&table).is_empty());
}

#[test]
fn record_numbers_count_blank_lines() {
    let table = text("\n\n品名,数量\n\n甲,1\r\n\r\n\r\n乙,2\n,\n丙,\"3\n\n\"\n\n丁,4");
    assert_eq!(table.header_row, 3);
    let numbers: Vec<u32> = table.rows.iter().map(|row| row.number).collect();
    assert_eq!(numbers, [5, 8, 10, 12]);
}

#[test]
fn header_rows_work_as_in_spreadsheets() {
    let content = "装箱单,,\n品名,数量,\n,,\n甲,1,\n";
    let table = text(content);
    assert_eq!(table.header_row, 2);
    assert_eq!(names(&table), ["品名", "数量"]);
    assert_eq!(rows(&table), [(4, vec!["甲", "1"])]);
    let table = read(content.as_bytes(), None, Some(1)).unwrap();
    assert_eq!(names(&table), ["装箱单", ""]);
    for row in [0, 3, 5] {
        assert_eq!(
            read(content.as_bytes(), None, Some(row)),
            Err(TableError::HeaderRow(row))
        );
    }
}

#[test]
fn there_is_one_unnamed_sheet() {
    let table = read(b"a\n1\n", Some(""), None).unwrap();
    assert_eq!(table.sheets, [""]);
    assert_eq!(table.sheet, "");
    assert_eq!(
        read(b"a\n1\n", Some("Sheet1"), None),
        Err(TableError::NoSuchSheet("Sheet1".into()))
    );
}

#[test]
fn empty_files_are_empty() {
    for bytes in [
        &b""[..],
        &b"\xEF\xBB\xBF"[..],
        &b"\n\n , ,\n\t\n"[..],
        "\u{3000}\n".as_bytes(),
    ] {
        assert_eq!(read(bytes, None, None), Err(TableError::Empty), "{bytes:?}");
    }
}

#[test]
fn files_over_the_size_limit_are_refused() {
    let mut bytes = b"a\n".repeat(FILE_MAX_BYTES / 2);
    let table = read(&bytes, None, None).unwrap();
    assert!(table.truncated);
    bytes.push(b'a');
    assert_eq!(read(&bytes, None, None), Err(TableError::TooLarge));
}

#[test]
fn rows_past_the_limit_are_not_read() {
    let content = |count: usize| {
        let mut content = String::from("序号\n");
        for row in 0..count {
            content.push_str(&format!("{row}\n\n"));
        }
        content
    };
    let table = text(&content(ROWS_MAX));
    assert_eq!(table.rows.len(), ROWS_MAX);
    assert!(!table.truncated);
    let table = text(&content(ROWS_MAX + 1));
    assert_eq!(table.rows.len(), ROWS_MAX);
    assert!(table.truncated);
    assert_eq!(
        table.rows.last().unwrap().cells[0],
        (ROWS_MAX - 1).to_string()
    );
}

#[test]
fn too_many_columns_and_long_cells() {
    let header = "a,".repeat(501);
    assert_eq!(
        read(format!("{header}\n1\n").as_bytes(), None, None),
        Err(TableError::Damaged("列太多（超过 500 列）".into()))
    );
    // 后面多出来的空格子不算
    let table = text(&format!(
        "a,b{}\n1,2{}\n",
        ",".repeat(1000),
        ",".repeat(1000)
    ));
    assert_eq!(table.columns.len(), 2);
    let table = text(&format!("a\n{}\n", "长".repeat(CELL_MAX_CHARS + 5)));
    assert_eq!(table.rows[0].cells[0].chars().count(), CELL_MAX_CHARS);
    assert_eq!(flags(&table), [(2, 0, CellFlag::Clipped)]);
}

#[test]
fn a_line_with_millions_of_delimiters_is_refused() {
    let file = format!("a{}\n", ",".repeat((1 << 20) + 1));
    assert_eq!(
        read(file.as_bytes(), None, None),
        Err(TableError::Damaged("有一行里的分隔符太多".into()))
    );
}

#[test]
fn files_that_are_not_tables_are_refused() {
    refused(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR", "不是表格文件");
    refused(b"\xFF\xD8\xFF\xE0\x00\x10JFIF", "不是表格文件");
    refused(b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "这是 PDF 文件");
    refused(b"a\0b\n", "不是表格文件");
    // UTF-16 里解出来也有 NUL
    refused(b"\xFF\xFEa\x00\x00\x00", "不是表格文件");
    for page in [
        "<html><body><table><tr><td>1</td></tr></table></body></html>",
        "  \r\n<!DOCTYPE html>\n",
        "<?xml version=\"1.0\"?><?mso-application progid=\"Excel.Sheet\"?>",
        "<TABLE border=1>",
    ] {
        refused(page.as_bytes(), "网页或 XML 格式的表格");
    }
    // 尖括号开头的表头照读
    assert_eq!(names(&text("<尺寸>,数量\n1,2\n")), ["<尺寸>", "数量"]);
}

#[test]
fn a_packing_list_starting_with_pk_is_not_taken_for_a_zip() {
    let table = text("PKG NO,QTY\n1,2\n");
    assert_eq!(table.format, Format::Text);
    assert_eq!(names(&table), ["PKG NO", "QTY"]);
}
