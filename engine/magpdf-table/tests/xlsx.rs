//! xlsx、xlsm：样本在测试里现造。

// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::{
    Book, Sheet, Style, Value, declare_size, flags, letters, n, names, reference, rows, t, zip_of,
};
use magpdf_table::{
    CELL_MAX_CHARS, COLUMNS_MAX, CellFlag, Format, ROWS_MAX, Table, TableError, read, read_for,
};

fn one(sheet: Sheet) -> Vec<u8> {
    Book::new([sheet]).build()
}

fn read_one(sheet: Sheet) -> Table {
    read(&one(sheet), None, None).unwrap()
}

/// 表头 `A1 = 值`，下面一行一个格子的表：返回各数据行的字和标记。
fn column(values: impl IntoIterator<Item = Value>) -> Table {
    let mut sheet = Sheet::new("Sheet1").row("A1", &["值"]);
    for (row, value) in values.into_iter().enumerate() {
        sheet = sheet.cell(&reference(row as u32 + 1, 0), value);
    }
    read_one(sheet)
}

fn texts(table: &Table) -> Vec<&str> {
    table.rows.iter().map(|row| row.cells[0].as_str()).collect()
}

#[test]
fn reads_the_header_and_rows_with_their_cell_values() {
    let sheet = Sheet::new("清单")
        .row("A1", &["品名", "数量", "单价", "合格"])
        .cell("A2", t("甲"))
        .cell("B2", n(12.0))
        .cell("C2", n(0.1 + 0.2))
        .cell("D2", Value::Bool(true))
        .cell("A3", Value::Inline("乙".into()))
        .cell("B3", Value::Formula("1+1".into(), 2.0))
        .cell("C3", Value::FormulaText("A1".into(), "文本".into()))
        .cell("D3", Value::Bool(false));
    let table = read_one(sheet);
    assert_eq!(table.format, Format::Xlsx);
    assert_eq!(table.sheets, ["清单"]);
    assert_eq!(table.sheet, "清单");
    assert_eq!(table.header_row, 1);
    assert_eq!(names(&table), ["品名", "数量", "单价", "合格"]);
    assert_eq!(letters(&table), ["A", "B", "C", "D"]);
    assert_eq!(
        rows(&table),
        [
            (2, vec!["甲", "12", "0.3", "TRUE"]),
            (3, vec!["乙", "2", "文本", "FALSE"]),
        ]
    );
    assert!(flags(&table).is_empty());
    assert!(!table.truncated && !table.garbled);
}

#[test]
fn numbers_are_written_by_value_not_by_their_format() {
    let table = column([
        Value::Styled(0.25, Style::Percent),
        Value::Styled(1234.5, Style::Thousands),
        Value::Styled(42.0, Style::Padded),
        Value::Styled(12.5, Style::ChineseGeneral),
        Value::Styled(3.5, Style::Kilograms),
        n(-0.0),
        n(1e-7),
        n(-3.0),
        n(1_234_567_890_123_456_789.0),
        n(f64::NAN),
        n(f64::INFINITY),
    ]);
    assert_eq!(
        texts(&table),
        [
            "0.25",
            "1234.5",
            "42",
            "12.5",
            "3.5",
            "0",
            "0.0000001",
            "-3",
            "1234567890123460000",
            "",
            ""
        ]
    );
    assert_eq!(
        flags(&table),
        [
            (10, 0, CellFlag::Imprecise),
            (11, 0, CellFlag::Error("#NUM!".into())),
            (12, 0, CellFlag::Error("#NUM!".into())),
        ]
    );
}

#[test]
fn dates_and_times_follow_the_number_format() {
    let half_past_two = 14.5 / 24.0;
    let table = column([
        Value::Styled(46_385.0, Style::Date),
        Value::Styled(46_385.0 + half_past_two, Style::DateTime),
        Value::Styled(46_385.0 + half_past_two + 5.0 / 86_400.0, Style::DateTime),
        Value::Styled(46_385.0, Style::DateTime),
        Value::Styled(half_past_two, Style::Time),
        Value::Styled(46_385.0, Style::ChineseDate),
        Value::Styled(1.5, Style::Duration),
        Value::Styled(60.0, Style::Date),
        Value::Iso("2026-12-29T14:30:00".into()),
        // 没有日期格式的照数写
        n(46_385.0),
    ]);
    assert_eq!(
        texts(&table),
        [
            "2026-12-29",
            "2026-12-29 14:30",
            "2026-12-29 14:30:05",
            "2026-12-29",
            "14:30",
            "2026-12-29",
            "36:00",
            "1900-02-29",
            "2026-12-29 14:30",
            "46385",
        ]
    );
}

#[test]
fn the_1904_date_system_is_followed() {
    let sheet = Sheet::new("Sheet1")
        .row("A1", &["日期"])
        .cell("A2", Value::Styled(46_385.0 - 1462.0, Style::Date));
    let file = Book::new([sheet]).date1904().build();
    let table = read(&file, None, None).unwrap();
    assert_eq!(texts(&table), ["2026-12-29"]);
}

#[test]
fn formula_errors_are_left_empty_and_flagged() {
    let table = column([
        Value::FormulaError("1/0".into(), "#DIV/0!".into()),
        Value::Error("#N/A".into()),
        Value::Error("#REF!".into()),
        Value::Error("#GETTING_DATA".into()),
    ]);
    assert_eq!(texts(&table), ["", "", "", ""]);
    assert_eq!(
        flags(&table),
        [
            (2, 0, CellFlag::Error("#DIV/0!".into())),
            (3, 0, CellFlag::Error("#N/A".into())),
            (4, 0, CellFlag::Error("#REF!".into())),
            (5, 0, CellFlag::Error("#GETTING_DATA".into())),
        ]
    );
}

#[test]
fn text_is_trimmed_and_rich_text_is_plain() {
    let table = column([
        t("\u{3000}\u{00A0} 甲 \u{FEFF}\u{200B}"),
        Value::Rich(vec!["富".into(), "文本".into()]),
        // Excel 把单元格里的回车写成 _x000D_
        t("a_x000D_\nb_x000D_c"),
        Value::Inline("  内嵌  ".into()),
        t(" \u{3000} "),
        t("最后"),
    ]);
    // 只有空白的那一行不算数据行
    assert_eq!(texts(&table), ["甲", "富文本", "a\nb\nc", "内嵌", "最后"]);
    let numbers: Vec<u32> = table.rows.iter().map(|row| row.number).collect();
    assert_eq!(numbers, [2, 3, 4, 5, 7]);
}

#[test]
fn long_cells_are_clipped() {
    let table = column([
        t(&"长".repeat(CELL_MAX_CHARS + 1)),
        t(&"x".repeat(CELL_MAX_CHARS)),
    ]);
    assert_eq!(table.rows[0].cells[0].chars().count(), CELL_MAX_CHARS);
    assert_eq!(table.rows[1].cells[0].len(), CELL_MAX_CHARS);
    assert_eq!(flags(&table), [(2, 0, CellFlag::Clipped)]);
}

/// 装箱单的样子：合并的标题、发票号和日期、空行，表头在第 4 行；下面隔一行是合计和制单人。
fn packing_list() -> Sheet {
    Sheet::new("装箱单")
        .cell("A1", t("PACKING LIST 装箱单"))
        .merge("A1:F1")
        .row("A2", &["Invoice No.:", "INV-2026-0012"])
        .cell("F2", t("2026-12-29"))
        .row(
            "A4",
            &["PO 号", "箱号", "件数", "品名", "毛重\n(KG)", "目的港"],
        )
        .row("A5", &["PO-1001", "BX0001", "2", "连衣裙", "12.5", "汉堡"])
        .merge("A5:A6")
        .row("B6", &["BX0002", "3", "衬衫", "8", "汉堡"])
        .row("A7", &["PO-1002", "BX0003", "1", "外套"])
        .cell("A9", t("合计"))
        .cell("C9", n(6.0))
        .cell("A11", t("制单：张三"))
}

#[test]
fn the_header_of_a_packing_list_is_found_below_its_title_block() {
    let file = one(packing_list());
    let table = read(&file, None, None).unwrap();
    assert_eq!(table.header_row, 4);
    assert_eq!(
        names(&table),
        ["PO 号", "箱号", "件数", "品名", "毛重 (KG)", "目的港"]
    );
    assert_eq!(
        rows(&table),
        [
            (5, vec!["PO-1001", "BX0001", "2", "连衣裙", "12.5", "汉堡"]),
            (6, vec!["PO-1001", "BX0002", "3", "衬衫", "8", "汉堡"]),
            (7, vec!["PO-1002", "BX0003", "1", "外套", "", ""]),
            (9, vec!["合计", "", "6", "", "", ""]),
            (11, vec!["制单：张三", "", "", "", "", ""]),
        ]
    );

    // 模板里写的列名在哪一行，哪一行就是表头：信息行紧挨着表头、和表格一样宽也不怕
    let crowded = Sheet::new("装箱单")
        .row(
            "A1",
            &["Shipper:", "ABC Trading", "Invoice No.:", "INV-0012"],
        )
        .row("A2", &["PO 号", "箱号", "件数", "目的港"])
        .row("A3", &["PO-1001", "BX0001", "2", "汉堡"]);
    let file = one(crowded);
    assert_eq!(read(&file, None, None).unwrap().header_row, 1);
    let wanted = |name: &str| ["箱号", "件数"].contains(&name);
    let table = read_for(&file, None, &wanted).unwrap();
    assert_eq!(table.header_row, 2);
    assert_eq!(rows(&table), [(3, vec!["PO-1001", "BX0001", "2", "汉堡"])]);
    // 一个都对不上时和不知道列名一样
    assert_eq!(read_for(&file, None, &|_| false), read(&file, None, None));
}

#[test]
fn merged_cells_carry_the_top_left_text() {
    let sheet = Sheet::new("Sheet1")
        .cell("A1", t("出货清单"))
        .merge("A1:D1")
        .row("A2", &["品名", "尺寸"])
        .merge("B2:D2")
        .cell("A3", t("甲"))
        .merge("A3:A4")
        .row("B3", &["1", "2", "3"])
        // 合并进去的格子里就算写了东西也不算
        .cell("A4", t("藏着的"))
        .row("B4", &["4", "5", "6"])
        .cell("A5", t("备注"))
        .merge("A5:D5")
        .cell("A6", t("乙"))
        .merge("A6:A7")
        .cell("B6", n(7.0))
        // 整列纵向合并以外没有别的内容：不算数据行
        .cell("A8", t("丙"));
    // 表头里“尺寸”横着合并了三列、下面直接是数据：光看宽度认不出（合并的格子只算一格），知道要用哪一列
    // 或者指定行号就行
    let file = one(sheet);
    let table = read_for(&file, None, &|name| name == "尺寸").unwrap();
    assert_eq!(table.header_row, 2);
    assert_eq!(read(&file, None, Some(2)).as_ref(), Ok(&table));
    assert_eq!(names(&table), ["品名", "尺寸", "尺寸", "尺寸"]);
    assert_eq!(
        rows(&table),
        [
            (3, vec!["甲", "1", "2", "3"]),
            (4, vec!["甲", "4", "5", "6"]),
            (5, vec!["备注"; 4]),
            (6, vec!["乙", "7", "", ""]),
            (8, vec!["丙", "", "", ""]),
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
fn merges_across_the_header_row_apply_to_both_sides() {
    let sheet = Sheet::new("Sheet1")
        .cell("C1", t("单位"))
        .merge("C1:C3")
        .row("A2", &["品名", "数量"])
        .row("A3", &["甲", "1"])
        .row("A4", &["乙", "2"])
        .cell("C4", Value::Error("#N/A".into()))
        .merge("C4:C5")
        .row("A5", &["丙", "3"]);
    let table = read(&one(sheet), None, Some(2)).unwrap();
    assert_eq!(names(&table), ["品名", "数量", "单位"]);
    assert_eq!(
        rows(&table),
        [
            (3, vec!["甲", "1", "单位"]),
            (4, vec!["乙", "2", ""]),
            (5, vec!["丙", "3", ""]),
        ]
    );
    assert_eq!(
        flags(&table),
        [
            (3, 2, CellFlag::Merged),
            (4, 2, CellFlag::Error("#N/A".into())),
            (5, 2, CellFlag::Merged),
            (5, 2, CellFlag::Error("#N/A".into())),
        ]
    );
}

#[test]
fn the_header_is_the_first_row_with_two_cells() {
    let sheet = Sheet::new("Sheet1")
        .row("A1", &["装箱单"])
        .row("A2", &["日期："])
        .row("A3", &["品名", "数量"])
        .row("A4", &["甲", "1"]);
    let table = read_one(sheet);
    assert_eq!(table.header_row, 3);
    assert_eq!(rows(&table), [(4, vec!["甲", "1"])]);

    // 找前 50 行
    let at = |row: u32| {
        let sheet = Sheet::new("Sheet1")
            .row("A1", &["标题"])
            .row(&reference(row - 1, 0), &["品名", "数量"])
            .row(&reference(row, 0), &["甲", "1"]);
        read_one(sheet).header_row
    };
    assert_eq!(at(50), 50);
    assert_eq!(at(51), 1);
}

#[test]
fn without_two_cells_the_first_row_with_content_is_the_header() {
    let sheet = Sheet::new("Sheet1")
        .row("B60", &["品名"])
        .row("B61", &["甲"]);
    let table = read_one(sheet);
    assert_eq!(table.header_row, 60);
    assert_eq!(names(&table), ["品名"]);
    assert_eq!(letters(&table), ["B"]);
    assert_eq!(rows(&table), [(61, vec!["甲"])]);
}

#[test]
fn a_given_header_row_must_have_text() {
    let sheet = Sheet::new("Sheet1")
        .row("A1", &["品名", "数量"])
        .cell("A3", Value::Error("#N/A".into()))
        .row("A4", &["甲", "1"])
        .cell("A5", t("标题"))
        .merge("A5:B6")
        .row("A7", &["乙", "2"]);
    let file = one(sheet);
    for row in [0, 2, 3, 8, 1_000_000] {
        assert_eq!(
            read(&file, None, Some(row)),
            Err(TableError::HeaderRow(row))
        );
    }
    // 合并带过来的字也算有字
    let table = read(&file, None, Some(6)).unwrap();
    assert_eq!(names(&table), ["标题", "标题"]);
    assert_eq!(rows(&table), [(7, vec!["乙", "2"])]);
    // 表头下面一行都没有
    let table = read(&file, None, Some(7)).unwrap();
    assert!(table.rows.is_empty());
}

#[test]
fn column_names_collapse_whitespace_and_may_be_empty() {
    let sheet = Sheet::new("Sheet1")
        .cell("A1", t("PO\n号  \u{3000}一"))
        .cell("C1", t("数量"))
        .row("A2", &["1", "2", "3"]);
    let table = read_one(sheet);
    assert_eq!(names(&table), ["PO 号 一", "", "数量"]);
}

#[test]
fn tables_away_from_a1_keep_their_row_numbers_and_letters() {
    let sheet = Sheet::new("Sheet1")
        .row("C5", &["品名", "数量"])
        .row("C7", &["甲", "1"])
        .row("AB8", &["远处"]);
    let table = read_one(sheet);
    assert_eq!(table.header_row, 5);
    assert_eq!(table.columns[0].letter, "C");
    assert_eq!(table.columns.last().unwrap().letter, "AB");
    let numbers: Vec<u32> = table.rows.iter().map(|row| row.number).collect();
    assert_eq!(numbers, [7, 8]);
}

#[test]
fn only_visible_sheets_are_listed_and_the_first_with_content_is_read() {
    let file = Book::new([
        Sheet::new("隐藏").row("A1", &["秘密"]).hidden(),
        Sheet::new("空"),
        Sheet::new("Data").row("A1", &["甲"]),
        Sheet::new("深藏").row("A1", &["更秘密"]).very_hidden(),
    ])
    .build();
    let table = read(&file, None, None).unwrap();
    assert_eq!(table.sheets, ["空", "Data"]);
    assert_eq!(table.sheet, "Data");
    for name in ["隐藏", "深藏", "data", "Data ", ""] {
        assert_eq!(
            read(&file, Some(name), None),
            Err(TableError::NoSuchSheet(name.into()))
        );
    }
    assert_eq!(read(&file, Some("空"), None), Err(TableError::Empty));
    assert_eq!(read(&file, Some("Data"), None).unwrap().sheet, "Data");
}

#[test]
fn all_sheets_are_listed_when_none_is_visible() {
    let file = Book::new([
        Sheet::new("甲").row("A1", &["a"]).hidden(),
        Sheet::new("乙").row("A1", &["b"]).very_hidden(),
    ])
    .build();
    let table = read(&file, Some("乙"), None).unwrap();
    assert_eq!(table.sheets, ["甲", "乙"]);
    assert_eq!(names(&table), ["b"]);
}

#[test]
fn macro_workbooks_are_read_like_any_other() {
    // xlsm 只是多带一个宏的部件，按内容认出来是一样的
    let mut parts = Book::new([Sheet::new("Sheet1").row("A1", &["a"])]).parts();
    parts.push(("xl/vbaProject.bin".to_string(), "宏".to_string()));
    let table = read(&zip_of(&parts), None, None).unwrap();
    assert_eq!(table.format, Format::Xlsx);
    assert_eq!(names(&table), ["a"]);
}

#[test]
fn chart_sheets_are_not_listed() {
    let mut parts = Book::new([
        Sheet::new("图").row("A1", &["图里的字"]),
        Sheet::new("表").row("A1", &["a"]),
    ])
    .parts();
    for (name, data) in &mut parts {
        if name == "xl/_rels/workbook.xml.rels" {
            *data = data.replace(
                r#"/relationships/worksheet" Target="worksheets/sheet1.xml""#,
                r#"/relationships/chartsheet" Target="worksheets/sheet1.xml""#,
            );
        }
    }
    let file = zip_of(&parts);
    let table = read(&file, None, None).unwrap();
    assert_eq!(table.sheets, ["表"]);
    assert_eq!(table.sheet, "表");
    assert_eq!(
        read(&file, Some("图"), None),
        Err(TableError::NoSuchSheet("图".into()))
    );
}

#[test]
fn a_workbook_without_content_is_empty() {
    let file = Book::new([
        Sheet::new("Sheet1").cell("B2", t("  ")),
        Sheet::new("Sheet2").merge("A1:B2"),
    ])
    .build();
    assert_eq!(read(&file, None, None), Err(TableError::Empty));
    assert_eq!(read(&file, Some("Sheet2"), None), Err(TableError::Empty));
    let no_sheets = Book::new([]).build();
    assert_eq!(read(&no_sheets, None, None), Err(TableError::Empty));
}

#[test]
fn too_many_columns_are_refused() {
    let wide = |last: u32| {
        Sheet::new("Sheet1")
            .row("A1", &["a", "b"])
            .row("A2", &["1"])
            .cell(&reference(1, last), t("远"))
    };
    let table = read_one(wide(COLUMNS_MAX as u32 - 1));
    assert_eq!(table.columns.len(), COLUMNS_MAX);
    let refused = || Err(TableError::Damaged("列太多（超过 500 列）".into()));
    assert_eq!(read(&one(wide(COLUMNS_MAX as u32)), None, None), refused());
    // 很下面的行也算，读到就停
    let sheet = Sheet::new("Sheet1")
        .row("A1", &["a", "b"])
        .row("A100", &["1"])
        .cell("XFD101", t("远"));
    assert_eq!(read(&one(sheet), None, None), refused());
}

#[test]
fn columns_beyond_what_excel_has_are_refused() {
    // 不写 r 的格子挨个往右排
    let mut parts = Book::new([Sheet::new("Sheet1")]).parts();
    let cells = "<c><v>1</v></c>".repeat(16_385);
    for (name, data) in &mut parts {
        if name == "xl/worksheets/sheet1.xml" {
            *data = format!(
                r#"<worksheet><sheetData><row r="1">{cells}</row></sheetData></worksheet>"#
            );
        }
    }
    assert_eq!(
        read(&zip_of(&parts), None, None),
        Err(TableError::Damaged("列太多（超过 500 列）".into()))
    );
}

#[test]
fn rows_past_the_limit_are_not_read() {
    let numbered = |count: u32| {
        let mut sheet = Sheet::new("Sheet1").row("A1", &["序号", "备注"]);
        // 每隔一行空一行：空行不算
        for row in 0..count {
            sheet = sheet.cell(&reference(row * 2 + 2, 0), n(f64::from(row)));
        }
        sheet
    };
    let table = read_one(numbered(ROWS_MAX as u32));
    assert_eq!(table.rows.len(), ROWS_MAX);
    assert!(!table.truncated);
    let table = read_one(numbered(ROWS_MAX as u32 + 100));
    assert_eq!(table.rows.len(), ROWS_MAX);
    assert!(table.truncated);
    let last = table.rows.last().unwrap();
    assert_eq!(last.number, (ROWS_MAX as u32 - 1) * 2 + 3);
    assert_eq!(last.cells, [(ROWS_MAX - 1).to_string(), String::new()]);
}

/// 同一个 2000 字的共享字符串引用 20 万次：铺开是 400 MB。
#[test]
fn shared_strings_referenced_many_times_are_bounded() {
    let cells: String = (0..ROWS_MAX as u32 + 1)
        .map(|row| {
            let cells: String = (0..10)
                .map(|col| format!(r#"<c r="{}" t="s"><v>0</v></c>"#, reference(row, col)))
                .collect();
            format!(r#"<row r="{}">{cells}</row>"#, row + 1)
        })
        .collect();
    let mut parts = Book::new([Sheet::new("Sheet1")]).parts();
    for (name, data) in &mut parts {
        match name.as_str() {
            "xl/sharedStrings.xml" => {
                *data = format!("<sst><si><t>{}</t></si></sst>", "x".repeat(CELL_MAX_CHARS));
            }
            "xl/worksheets/sheet1.xml" => {
                *data = format!("<worksheet><sheetData>{cells}</sheetData></worksheet>");
            }
            _ => {}
        }
    }
    assert_eq!(read(&zip_of(&parts), None, None), Err(TableError::TooLarge));
}

#[test]
fn oversized_parts_are_refused_before_they_are_read() {
    let file = Book::new([
        Sheet::new("小").row("A1", &["a"]),
        Sheet::new("大").row("A1", &["b"]),
    ])
    .build();
    const MIB: u32 = 1 << 20;
    let sheet = declare_size(file.clone(), "xl/worksheets/sheet1.xml", 513 * MIB);
    assert_eq!(read(&sheet, None, None), Err(TableError::TooLarge));
    // 加上共享字符串一起超过 512 MB
    let both = declare_size(file.clone(), "xl/sharedStrings.xml", 300 * MIB);
    let both = declare_size(both, "xl/worksheets/sheet1.xml", 300 * MIB);
    assert_eq!(read(&both, Some("小"), None), Err(TableError::TooLarge));
    // 不读的工作表大不要紧
    let other = declare_size(file.clone(), "xl/worksheets/sheet2.xml", 600 * MIB);
    assert_eq!(read(&other, None, None).unwrap().sheet, "小");
    assert_eq!(read(&other, Some("大"), None), Err(TableError::TooLarge));
    // 全部加起来超过 2 GB
    let total = declare_size(file.clone(), "xl/worksheets/sheet2.xml", u32::MAX - 1);
    assert_eq!(read(&total, None, None), Err(TableError::TooLarge));
    let styles = declare_size(file.clone(), "xl/styles.xml", 33 * MIB);
    assert_eq!(read(&styles, None, None), Err(TableError::TooLarge));
}

#[test]
fn many_sheets_pointing_at_one_big_part_are_refused() {
    let mut parts = Book::new([Sheet::new("甲"), Sheet::new("乙"), Sheet::new("丙")]).parts();
    for (name, data) in &mut parts {
        if name == "xl/_rels/workbook.xml.rels" {
            *data = data
                .replace("sheet2.xml", "sheet1.xml")
                .replace("sheet3.xml", "sheet1.xml");
        }
    }
    let file = declare_size(zip_of(&parts), "xl/worksheets/sheet1.xml", 200 << 20);
    // 指定一个工作表只读一遍
    assert_eq!(read(&file, Some("丙"), None), Err(TableError::Empty));
    assert_eq!(read(&file, None, None), Err(TableError::TooLarge));
}

#[test]
fn a_cell_with_megabytes_of_text_is_refused() {
    // 超过 32 MB 的部件读之前先看一遍；用很多小段凑到 33 MB
    let padding = format!("<x/>{}", " ".repeat(1 << 20)).repeat(33);
    let cell = |text: &str| format!(r#"<c r="A1" t="inlineStr"><is><t>{text}</t></is></c>"#);
    let sheet = |cell: &str| {
        let mut parts = Book::new([Sheet::new("Sheet1")]).parts();
        for (name, data) in &mut parts {
            if name == "xl/worksheets/sheet1.xml" {
                *data = format!(
                    r#"<worksheet><sheetData><row r="1">{cell}</row>{padding}</sheetData></worksheet>"#
                );
            }
        }
        read(&zip_of(&parts), None, None)
    };
    assert_eq!(names(&sheet(&cell("货号")).unwrap()), ["货号"]);
    // 大部件里的合并区也在这一遍里数
    let merges = r#"<c r="A1"/><mergeCell ref="A1:B1"/>"#.repeat(200_001);
    assert_eq!(
        sheet(&merges),
        Err(TableError::Damaged("合并的格子太多".into()))
    );
    assert_eq!(
        sheet(&cell(&"a".repeat(5 << 20))),
        Err(TableError::TooLarge)
    );
    // 实体把字切成很多小段，加起来一样算
    assert_eq!(
        sheet(&cell(&"a&amp;".repeat(1 << 20))),
        Err(TableError::TooLarge)
    );

    let mut parts = Book::new([Sheet::new("Sheet1").row("A1", &["a"])]).parts();
    for (name, data) in &mut parts {
        if name == "xl/sharedStrings.xml" {
            *data = format!(
                "<sst><si><t>{}</t></si>{padding}</sst>",
                "a".repeat(5 << 20)
            );
        }
    }
    assert_eq!(read(&zip_of(&parts), None, None), Err(TableError::TooLarge));
}

/// 两万种单元格格式共用一个 100 KB 的字体名：calamine 会复制出 2 GB。
#[test]
fn style_tables_that_would_be_copied_many_times_are_refused() {
    let mut parts = Book::new([Sheet::new("Sheet1").row("A1", &["a"])]).parts();
    let styles = format!(
        r#"<styleSheet><fonts><font><name val="{}"/></font></fonts><cellXfs>{}</cellXfs></styleSheet>"#,
        "f".repeat(100_000),
        r#"<xf fontId="0"/>"#.repeat(20_000)
    );
    for (name, data) in &mut parts {
        if name == "xl/styles.xml" {
            data.clone_from(&styles);
        }
    }
    assert_eq!(read(&zip_of(&parts), None, None), Err(TableError::TooLarge));
}

#[test]
fn too_many_or_overlapping_merges_are_refused() {
    let mut many = Sheet::new("Sheet1").row("A1", &["a"]);
    many.merges = (0..200_001)
        .map(|row| format!("B{0}:C{0}", row + 2))
        .collect();
    assert_eq!(
        read(&one(many), None, None),
        Err(TableError::Damaged("合并的格子太多".into()))
    );
    // 左上角排成反对角线、都铺到同一个右下角：每个左上角都不在别的合并区里
    let mut overlapping = Sheet::new("Sheet1");
    for row in 0..20u32 {
        let at = reference(row, 19 - row);
        overlapping = overlapping
            .cell(&at, t("x"))
            .merge(&format!("{at}:{}", reference(19, 19)));
    }
    assert_eq!(
        read(&one(overlapping), None, None),
        Err(TableError::Damaged("合并的格子互相重叠".into()))
    );
}

#[test]
fn other_zip_files_are_named() {
    for (name, content, kind) in [
        ("word/document.xml", "<document/>", "这是 Word 文档"),
        (
            "ppt/presentation.xml",
            "<presentation/>",
            "这是 PowerPoint 演示文稿",
        ),
        ("xl/workbook.bin", "", "xlsb 格式"),
        (
            "mimetype",
            "application/vnd.oasis.opendocument.spreadsheet",
            "ODS 格式",
        ),
        (
            "mimetype",
            "application/vnd.oasis.opendocument.text",
            "这是 OpenDocument 文档",
        ),
        ("Index/Document.iwa", "", "Numbers 表格"),
        ("readme.txt", "hello", "不是 Excel 表格"),
    ] {
        let file = zip_of(&[(name, content)]);
        assert_eq!(
            read(&file, None, None),
            Err(TableError::Unsupported(kind.into())),
            "{name}"
        );
    }
    // 别的 Office 包（目录在 _rels/.rels 里，但根元素不是工作簿）
    let visio = zip_of(&[
        (
            "_rels/.rels",
            r#"<Relationships><Relationship Id="r1" Type="x/relationships/officeDocument" Target="visio/document.xml"/></Relationships>"#,
        ),
        ("visio/_rels/document.xml.rels", "<Relationships/>"),
        ("visio/document.xml", "<VisioDocument/>"),
    ]);
    assert_eq!(
        read(&visio, None, None),
        Err(TableError::Unsupported("不是 Excel 表格".into()))
    );
    // 一个文件都没有的 zip
    let mut empty = b"PK\x05\x06".to_vec();
    empty.resize(22, 0);
    assert_eq!(
        read(&empty, None, None),
        Err(TableError::Unsupported("不是 Excel 表格".into()))
    );
}

#[test]
fn encrypted_workbooks_are_refused() {
    let file = include_bytes!("data/encrypted.xlsx");
    assert_eq!(read(file, None, None), Err(TableError::Password));
}

#[test]
fn damaged_workbooks_are_reported() {
    let good = one(Sheet::new("Sheet1").row("A1", &["a", "b"]));
    assert!(matches!(
        read(&good[..good.len() / 2], None, None),
        Err(TableError::Damaged(_))
    ));
    let broken = |part: &str, content: &str| {
        let mut parts = Book::new([Sheet::new("Sheet1").row("A1", &["a"])]).parts();
        parts.retain(|(name, _)| name != part);
        if !content.is_empty() {
            parts.push((part.to_string(), content.to_string()));
        }
        read(&zip_of(&parts), None, None)
    };
    for (part, content) in [
        ("xl/_rels/workbook.xml.rels", ""),
        ("xl/sharedStrings.xml", "<sst></sst>"),
        (
            "xl/worksheets/sheet1.xml",
            r#"<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c>"#,
        ),
        ("xl/worksheets/sheet1.xml", ""),
    ] {
        assert!(
            matches!(broken(part, content), Err(TableError::Damaged(_))),
            "{part}: {content}"
        );
    }
}
