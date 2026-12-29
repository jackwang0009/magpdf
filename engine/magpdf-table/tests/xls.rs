//! xls：样本由 `data/make_xls.py` 造。

// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::io::{Cursor, Read, Write};

use common::{flags, letters, names, rows};
use magpdf_table::{CELL_MAX_CHARS, CellFlag, Format, TableError, read, read_for};

const BASIC: &[u8] = include_bytes!("data/basic.xls");
const DATE1904: &[u8] = include_bytes!("data/date1904.xls");
const CORNERS: &[u8] = include_bytes!("data/corners.xls");

#[test]
fn cells_are_read_by_value_from_the_first_visible_sheet_with_content() {
    let table = read(BASIC, None, None).unwrap();
    assert_eq!(table.format, Format::Xls);
    // 隐藏、深度隐藏的不列；空表列出来但跳过
    assert_eq!(table.sheets, ["空表", "清单", "合并"]);
    assert_eq!(table.sheet, "清单");
    assert_eq!(table.header_row, 1);
    assert_eq!(
        names(&table),
        ["品名", "数量", "单价", "日期", "时间", "备注"]
    );
    assert_eq!(letters(&table), ["A", "B", "C", "D", "E", "F"]);
    assert!(!table.truncated && !table.garbled);
    let long = "长".repeat(CELL_MAX_CHARS);
    assert_eq!(
        rows(&table),
        [
            (2, vec!["甲", "12", "0.3", "2026-12-29", "14:30", "含,逗号"]),
            (
                3,
                vec![
                    "乙",
                    "-3",
                    "1234567890123460000",
                    "2026-12-29 14:30:05",
                    "36:00",
                    "TRUE"
                ]
            ),
            (4, vec!["丙", "", "", "5", "公式的字", "FALSE"]),
            (6, vec!["丁", "12.5", "3.5", "0.25", "1234.5", "42"]),
            (7, vec![long.as_str(), "", "", "", "", "尾"]),
        ]
    );
    assert_eq!(
        flags(&table),
        [
            (3, 2, CellFlag::Imprecise),
            (4, 1, CellFlag::Error("#N/A".into())),
            (4, 2, CellFlag::Error("#DIV/0!".into())),
            (7, 0, CellFlag::Clipped),
        ]
    );
}

#[test]
fn merged_cells_carry_the_top_left_text() {
    // 第 1 行是整行合并的标题；表头在第 2 行，“尺寸”横着合并了三列、下面直接是数据。这种表头光看宽度认不出
    // （合并的格子只算一格），知道要用哪一列就认得出
    let table = read_for(BASIC, Some("合并"), &|name| name == "尺寸").unwrap();
    assert_eq!(table.header_row, 2);
    assert_eq!(read(BASIC, Some("合并"), Some(2)).as_ref(), Ok(&table));
    assert_eq!(names(&table), ["品名", "尺寸", "尺寸", "尺寸"]);
    assert_eq!(
        rows(&table),
        [
            (3, vec!["甲", "21", "22", "23"]),
            (4, vec!["甲", "31", "32", "33"]),
            (5, vec!["备注：两行"; 4]),
        ]
    );
    assert_eq!(
        flags(&table),
        [
            (4, 0, CellFlag::Merged),
            (5, 1, CellFlag::Merged),
            (5, 2, CellFlag::Merged),
            (5, 3, CellFlag::Merged),
        ]
    );
}

#[test]
fn a_header_row_can_be_given_and_an_empty_one_is_refused() {
    let table = read(BASIC, Some("清单"), Some(6)).unwrap();
    assert_eq!(table.header_row, 6);
    assert_eq!(names(&table), ["丁", "12.5", "3.5", "0.25", "1234.5", "42"]);
    assert_eq!(table.rows.len(), 1);
    for row in [0, 5, 8, 70_000] {
        assert_eq!(
            read(BASIC, Some("清单"), Some(row)),
            Err(TableError::HeaderRow(row))
        );
    }
}

#[test]
fn sheets_are_chosen_by_their_exact_name() {
    for name in ["隐藏", "清单 ", "没有"] {
        assert_eq!(
            read(BASIC, Some(name), None),
            Err(TableError::NoSuchSheet(name.into()))
        );
    }
    assert_eq!(read(BASIC, Some("空表"), None), Err(TableError::Empty));
}

#[test]
fn the_1904_date_system_is_followed() {
    let table = read(DATE1904, None, None).unwrap();
    assert_eq!(rows(&table), [(2, vec!["2026-12-29", "2026-12-29 08:00"])]);
}

#[test]
fn only_the_used_rows_and_columns_are_laid_out() {
    // 只有 A1 和 IV65536 两格
    let table = read(CORNERS, None, None).unwrap();
    assert_eq!(table.columns.len(), 256);
    assert_eq!(table.columns[0].letter, "A");
    assert_eq!(table.columns[255].letter, "IV");
    assert_eq!(table.rows.len(), 1);
    assert_eq!(table.rows[0].number, 65_536);
    assert_eq!(table.rows[0].cells[255], "远");
}

/// 样本里的工作簿流，经 `change` 改过再装回去。
fn with_stream(change: impl Fn(&mut Vec<u8>)) -> Vec<u8> {
    let mut file = cfb::CompoundFile::open(Cursor::new(BASIC.to_vec())).unwrap();
    let mut stream = Vec::new();
    file.open_stream("/Workbook")
        .unwrap()
        .read_to_end(&mut stream)
        .unwrap();
    change(&mut stream);
    ole(&[("/Workbook", &stream)])
}

fn ole(streams: &[(&str, &[u8])]) -> Vec<u8> {
    let mut file = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
    for (path, data) in streams {
        let mut stream = file.create_stream(path).unwrap();
        stream.write_all(data).unwrap();
        stream.flush().unwrap();
    }
    file.flush().unwrap();
    file.into_inner().into_inner()
}

#[test]
fn password_protected_workbooks_are_refused() {
    // 在开头的 BOF 后面插一条 FilePass：RC4（1）和 XOR 混淆（0，calamine 自己认不出来）
    for kind in [1u16, 0] {
        let locked = with_stream(|stream| {
            let after_bof = 4 + usize::from(u16::from_le_bytes([stream[2], stream[3]]));
            let mut record = vec![0x2F, 0x00, 6, 0];
            record.extend_from_slice(&kind.to_le_bytes());
            record.extend_from_slice(&[1, 2, 3, 4]);
            stream.splice(after_bof..after_bof, record);
        });
        assert_eq!(
            read(&locked, None, None),
            Err(TableError::Password),
            "{kind}"
        );
    }
}

#[test]
fn other_ole_files_are_named() {
    for (stream, kind) in [
        ("/WordDocument", "这是 Word 文档"),
        ("/PowerPoint Document", "这是 PowerPoint 演示文稿"),
        ("/__properties_version1.0", "这是 Outlook 邮件"),
        ("/Other", "不是 Excel 表格"),
    ] {
        let file = ole(&[(stream, b"abc")]);
        assert_eq!(
            read(&file, None, None),
            Err(TableError::Unsupported(kind.into()))
        );
    }
}

/// 各工作表子流在工作簿流里的位置（照 BoundSheet8 记录）。
fn sheet_offsets(stream: &[u8]) -> Vec<usize> {
    let mut offsets = Vec::new();
    let mut at = 0;
    loop {
        let kind = u16::from_le_bytes([stream[at], stream[at + 1]]);
        let size = usize::from(u16::from_le_bytes([stream[at + 2], stream[at + 3]]));
        if kind == 0x0085 {
            offsets.push(u32::from_le_bytes(stream[at + 4..at + 8].try_into().unwrap()) as usize);
        }
        if kind == 0x000A {
            return offsets;
        }
        at += 4 + size;
    }
}

#[test]
fn damaged_workbooks_are_reported() {
    let cut = &BASIC[..BASIC.len() / 3];
    assert!(matches!(read(cut, None, None), Err(TableError::Damaged(_))));
    // 工作簿流在全局部分、或者要读的工作表中间断掉
    let no_globals_end = with_stream(|stream| stream.truncate(100));
    let cut_sheet = with_stream(|stream| {
        let second = sheet_offsets(stream)[1];
        stream.truncate(second + 30);
    });
    // 偏移指到流外面
    let outside = with_stream(|stream| stream.truncate(sheet_offsets(stream)[1] - 1));
    for file in [no_globals_end, cut_sheet, outside] {
        assert!(matches!(
            read(&file, Some("清单"), None),
            Err(TableError::Damaged(_))
        ));
    }
}

/// 一条记录。
fn record(kind: u16, data: &[u8]) -> Vec<u8> {
    let mut record = kind.to_le_bytes().to_vec();
    record.extend_from_slice(&(data.len() as u16).to_le_bytes());
    record.extend_from_slice(data);
    record
}

/// 手工拼一个 BIFF8 的 xls：全局部分放 `globals`，每个工作表一串记录。
fn workbook(globals: &[Vec<u8>], sheets: &[(&str, Vec<Vec<u8>>)]) -> Vec<u8> {
    ole(&[("/Workbook", &workbook_stream(globals, sheets))])
}

fn workbook_stream(globals: &[Vec<u8>], sheets: &[(&str, Vec<Vec<u8>>)]) -> Vec<u8> {
    let bof = |kind: u16| {
        let mut data = 0x0600u16.to_le_bytes().to_vec();
        data.extend_from_slice(&kind.to_le_bytes());
        data.extend_from_slice(&[0; 12]);
        record(0x0809, &data)
    };
    let mut stream = bof(0x0005);
    let mut patches = Vec::new();
    for (name, _) in sheets {
        let mut data = vec![0; 6];
        data.push(name.encode_utf16().count() as u8);
        data.push(1);
        data.extend(name.encode_utf16().flat_map(u16::to_le_bytes));
        patches.push(stream.len() + 4);
        stream.extend(record(0x0085, &data));
    }
    for global in globals {
        stream.extend_from_slice(global);
    }
    stream.extend(record(0x000A, &[]));
    for ((_, records), at) in sheets.iter().zip(patches) {
        let offset = stream.len() as u32;
        stream[at..at + 4].copy_from_slice(&offset.to_le_bytes());
        stream.extend(bof(0x0010));
        for record in records {
            stream.extend_from_slice(record);
        }
        stream.extend(record(0x000A, &[]));
    }
    stream
}

/// 共享字符串表：ASCII 用单字节存，别的用 UTF-16。
fn shared(strings: &[&str]) -> Vec<u8> {
    let mut data = (strings.len() as u32).to_le_bytes().repeat(2);
    for string in strings {
        data.extend_from_slice(&(string.encode_utf16().count() as u16).to_le_bytes());
        data.push(u8::from(!string.is_ascii()));
        if string.is_ascii() {
            data.extend_from_slice(string.as_bytes());
        } else {
            data.extend(string.encode_utf16().flat_map(u16::to_le_bytes));
        }
    }
    record(0x00FC, &data)
}

/// 格子记录开头的行号、列号、格式。
fn head(row: u16, col: u16) -> Vec<u8> {
    [row, col, 0].iter().flat_map(|v| v.to_le_bytes()).collect()
}

fn label(row: u16, col: u16, string: u32) -> Vec<u8> {
    let mut data = head(row, col);
    data.extend_from_slice(&string.to_le_bytes());
    record(0x00FD, &data)
}

fn formula(row: u16, col: u16, result: [u8; 8]) -> Vec<u8> {
    let mut data = head(row, col);
    data.extend_from_slice(&result);
    data.extend_from_slice(&[0; 6]);
    record(0x0006, &data)
}

/// 一段连着的整数。
fn mul_rk(row: u16, first: u16, values: &[i32]) -> Vec<u8> {
    let mut data = [row, first]
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect::<Vec<u8>>();
    for value in values {
        data.extend_from_slice(&[0, 0]);
        data.extend_from_slice(&((value << 2) | 2).to_le_bytes());
    }
    data.extend_from_slice(&(first + values.len() as u16 - 1).to_le_bytes());
    record(0x00BD, &data)
}

#[test]
fn formula_results_are_turned_into_plain_cells() {
    let mut text = vec![3, 0, 1];
    text.extend("结果字".encode_utf16().flat_map(u16::to_le_bytes));
    let file = workbook(
        &[shared(&["a", "b", "c", "d"])],
        &[(
            "表",
            vec![
                label(0, 0, 0),
                label(0, 1, 1),
                label(0, 2, 2),
                label(0, 3, 3),
                formula(1, 0, [1, 0, 1, 0, 0, 0, 0xFF, 0xFF]),
                formula(1, 1, [3, 0, 0, 0, 0, 0, 0xFF, 0xFF]),
                formula(1, 2, [0, 0, 0, 0, 0, 0, 0xFF, 0xFF]),
                record(0x0207, &text),
                formula(1, 3, 2.5f64.to_le_bytes()),
            ],
        )],
    );
    let table = read(&file, None, None).unwrap();
    assert_eq!(rows(&table), [(2, vec!["TRUE", "", "结果字", "2.5"])]);
}

#[test]
fn rows_and_columns_far_apart_keep_their_places() {
    let file = workbook(
        &[shared(&["a", "远"])],
        &[(
            "表",
            vec![
                label(0, 0, 0),
                mul_rk(0, 5, &[1, 2, 3]),
                mul_rk(40_000, 5, &[4, 5, 6]),
                label(60_000, 200, 1),
            ],
        )],
    );
    let table = read(&file, None, None).unwrap();
    assert_eq!(table.columns.len(), 201);
    assert_eq!(&names(&table)[..8], ["a", "", "", "", "", "1", "2", "3"]);
    assert_eq!(table.rows[0].number, 40_001);
    assert_eq!(&table.rows[0].cells[5..8], ["4", "5", "6"]);
    assert_eq!(table.rows[1].number, 60_001);
    assert_eq!(table.rows[1].cells[200], "远");
}

#[test]
fn amplifying_workbooks_are_refused() {
    let header = |records: Vec<Vec<u8>>| [("表", records)];
    // 3 万字的共享字符串引用 5000 次：calamine 会复制 1.5 亿个字
    let long = "x".repeat(30_000);
    let copies = workbook(
        &[shared(&[&long])],
        &header((0..5000).map(|row| label(row, 0, 0)).collect()),
    );
    assert_eq!(read(&copies, None, None), Err(TableError::TooLarge));
    // 3 万行、400 列斜着放：丢掉读不到的行以后铺开还超过 600 万格
    let diagonal = workbook(
        &[],
        &header(
            (0..30_000u16)
                .map(|row| mul_rk(row, row % 400, &[1]))
                .collect(),
        ),
    );
    assert_eq!(read(&diagonal, None, None), Err(TableError::TooLarge));
    // 续记录太多（calamine 处理起来是平方级的）
    let mut continues = shared(&["a"]);
    for _ in 0..20_000 {
        continues.extend(record(0x003C, &[]));
    }
    let continues = workbook(&[continues], &header(vec![label(0, 0, 0)]));
    assert_eq!(read(&continues, None, None), Err(TableError::TooLarge));
    // 工作表太多
    let sheets: Vec<String> = (0..1001).map(|index| index.to_string()).collect();
    let sheets: Vec<(&str, Vec<Vec<u8>>)> = sheets
        .iter()
        .map(|name| (name.as_str(), Vec::new()))
        .collect();
    assert_eq!(
        read(&workbook(&[], &sheets), None, None),
        Err(TableError::Damaged("工作表太多（超过 1000 个）".into()))
    );
}

#[test]
fn many_sheets_sharing_one_big_stream_are_refused() {
    // 一千个工作表的偏移都指向最后那一段 320 KB 的记录
    let names: Vec<String> = (0..1000).map(|index| index.to_string()).collect();
    let mut sheets: Vec<(&str, Vec<Vec<u8>>)> = names
        .iter()
        .map(|name| (name.as_str(), Vec::new()))
        .collect();
    sheets[999].1 = vec![record(0x0200, &[0; 8000]); 40];
    let mut stream = workbook_stream(&[], &sheets);
    let last = *sheet_offsets(&stream).last().unwrap() as u32;
    let mut at = 0;
    while u16::from_le_bytes([stream[at], stream[at + 1]]) != 0x000A {
        if stream[at..at + 2] == [0x85, 0x00] {
            stream[at + 4..at + 8].copy_from_slice(&last.to_le_bytes());
        }
        at += 4 + usize::from(u16::from_le_bytes([stream[at + 2], stream[at + 3]]));
    }
    let file = ole(&[("/Workbook", &stream)]);
    assert_eq!(read(&file, Some("7"), None), Err(TableError::Empty));
    assert_eq!(read(&file, None, None), Err(TableError::TooLarge));
}

#[test]
fn a_sheet_too_big_to_lay_out_is_cut_after_the_row_limit() {
    // 6.5 万行、列轮着用满 100 列：铺开超过 600 万格，读前 2 万个数据行就够
    let mut records = vec![label(0, 0, 0), label(0, 1, 0)];
    for row in 1..=u16::MAX {
        records.push(mul_rk(row, 0, &[i32::from(row)]));
        records.push(mul_rk(row, 1 + row % 99, &[2]));
    }
    let file = workbook(&[shared(&["a"])], &[("表", records)]);
    for (header_row, first) in [(None, 2), (Some(30_001), 30_002)] {
        let table = read(&file, None, header_row).unwrap();
        assert!(table.truncated, "{header_row:?}");
        assert_eq!(table.columns.len(), 100);
        assert_eq!(table.rows.len(), 20_000);
        assert_eq!(table.rows[0].number, first);
        assert_eq!(table.rows[0].cells[0], (first - 1).to_string());
        assert_eq!(table.rows[19_999].number, first + 19_999);
    }
}
