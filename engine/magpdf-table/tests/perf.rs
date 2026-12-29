//! 耗时和内存。默认不跑：
//!
//!     cargo test --release --locked -p magpdf-table --test perf -- --ignored --nocapture --test-threads=1
//!
//! 大的 xls 另外用 `data/make_xls.py --big 路径` 造，再设 `MAGPDF_TABLE_BIG_XLS=路径`。
//! 目标（开发机，release）：20000 行 × 20 列的 xlsx 不超过 2 秒，同样的 csv 不超过 0.5 秒，峰值内存不超过 300 MB。
//! 后面几个是故意做出来的坏文件，看最坏要多少时间和内存。

// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::time::Instant;

use common::memory::{Counting, peak_since};
use common::{Book, Sheet, reference, zip_of};
use magpdf_table::{Table, read};

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// 量一次：时间、读的过程中最多分配的内存（不算文件本身）。
fn measure(what: &str, bytes: &[u8]) -> Table {
    let start = Instant::now();
    let (table, memory) = peak_since(|| read(bytes, None, None).unwrap());
    let took = start.elapsed();
    println!(
        "{what}：文件 {} KB，{} 行 × {} 列，{took:.2?}，峰值多分配 {} MB",
        bytes.len() >> 10,
        table.rows.len(),
        table.columns.len(),
        memory >> 20,
    );
    table
}

/// 奇数列是数，偶数列是各不相同的字。
fn value(row: u32, col: u32) -> (bool, String) {
    if col % 2 == 1 {
        (true, format!("{}", f64::from(row * 100 + col) + 0.5))
    } else {
        (false, format!("货号-{row:05}-{col}"))
    }
}

/// `rows` 个数据行、`cols` 列的 xlsx，字用共享字符串。
fn xlsx(rows: u32, cols: u32) -> Vec<u8> {
    let mut shared = String::new();
    let mut count = 0;
    let mut data = String::new();
    for row in 0..=rows {
        data.push_str(&format!(r#"<row r="{}">"#, row + 1));
        for col in 0..cols {
            let at = reference(row, col);
            let (number, text) = value(row, col);
            if number && row > 0 {
                data.push_str(&format!(r#"<c r="{at}"><v>{text}</v></c>"#));
            } else {
                shared.push_str(&format!("<si><t>{text}</t></si>"));
                data.push_str(&format!(r#"<c r="{at}" t="s"><v>{count}</v></c>"#));
                count += 1;
            }
        }
        data.push_str("</row>");
    }
    let mut parts = Book::new([Sheet::new("Sheet1")]).parts();
    for (name, part) in &mut parts {
        match name.as_str() {
            "xl/sharedStrings.xml" => *part = format!("<sst>{shared}</sst>"),
            "xl/worksheets/sheet1.xml" => {
                *part = format!("<worksheet><sheetData>{data}</sheetData></worksheet>");
            }
            _ => {}
        }
    }
    zip_of(&parts)
}

fn csv(rows: u32, cols: u32) -> Vec<u8> {
    let mut content = String::new();
    for row in 0..=rows {
        let line: Vec<String> = (0..cols).map(|col| value(row, col).1).collect();
        content.push_str(&line.join(","));
        content.push('\n');
    }
    content.into_bytes()
}

#[test]
#[ignore = "量耗时用"]
fn xlsx_20000_by_20() {
    let table = measure("xlsx 20000×20", &xlsx(20_000, 20));
    assert_eq!(table.rows.len(), 20_000);
}

#[test]
#[ignore = "量耗时用"]
fn xlsx_20000_by_100() {
    let table = measure("xlsx 20000×100", &xlsx(20_000, 100));
    assert_eq!(table.columns.len(), 100);
}

#[test]
#[ignore = "量耗时用"]
fn csv_20000_by_20() {
    let table = measure("csv 20000×20", &csv(20_000, 20));
    assert_eq!(table.rows.len(), 20_000);
}

#[test]
#[ignore = "量耗时用"]
fn xls_with_only_the_two_corner_cells() {
    let table = measure("xls 只有 A1 和 IV65536", include_bytes!("data/corners.xls"));
    assert_eq!(table.columns.len(), 256);
}

/// 对照：直接用 calamine 打开只有两个角格子的 xls 要多少内存（我们先压紧行列就是为了避开它）。
#[test]
#[ignore = "量耗时用"]
fn calamine_alone_on_the_corner_cells() {
    use calamine::Reader;
    let bytes = include_bytes!("data/corners.xls");
    let start = Instant::now();
    let (cells, memory) = peak_since(|| {
        let mut xls = calamine::Xls::new(std::io::Cursor::new(&bytes[..])).unwrap();
        let range = xls.worksheet_range("Sheet1").unwrap();
        range.get_size()
    });
    println!(
        "calamine 直接读两个角格子的 xls：铺开 {cells:?} 格，{:.2?}，峰值多分配 {} MB",
        start.elapsed(),
        memory >> 20,
    );
}

/// 读一个故意做坏的文件，不管读成什么样，只看时间和内存。
fn measure_hostile(what: &str, bytes: &[u8]) {
    let start = Instant::now();
    let (result, memory) = peak_since(|| read(bytes, None, None).map(|table| table.rows.len()));
    println!(
        "{what}：文件 {} KB，{result:?}，{:.2?}，峰值多分配 {} MB",
        bytes.len() >> 10,
        start.elapsed(),
        memory >> 20,
    );
}

#[test]
#[ignore = "量耗时用"]
fn hostile_csv_files() {
    measure_hostile("32 MB 逗号", &b",".repeat(32 << 20));
    measure_hostile("32 MB 引号里换行", &b"\"\n\",".repeat((32 << 20) / 4));
    // 不到分隔符上限的一条记录，重复很多次
    let record = format!("{}\n", "\"\n\",".repeat((1 << 20) - 1));
    measure_hostile("每条记录一百万格", record.repeat(8).as_bytes());
    measure_hostile("32 MB 空行", &b"\n".repeat(32 << 20));
}

#[test]
#[ignore = "量耗时用"]
fn hostile_xlsx_with_one_enormous_cell() {
    let mut parts = Book::new([Sheet::new("Sheet1")]).parts();
    for (name, data) in &mut parts {
        if name == "xl/worksheets/sheet1.xml" {
            *data = format!(
                r#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>{}</t></is></c></row></sheetData></worksheet>"#,
                "a".repeat(500 << 20)
            );
        }
    }
    let file = zip_of(&parts);
    drop(parts);
    measure_hostile("一格 500 MB 的字", &file);
}

/// 按任务书的上限（解开 512 MiB）里能做出的最坏情况：共享字符串全部读进内存。
#[test]
#[ignore = "量耗时用"]
fn hostile_xlsx_with_the_most_shared_strings() {
    let mut parts = Book::new([Sheet::new("Sheet1").row("A1", &["a"])]).parts();
    for (name, data) in &mut parts {
        if name == "xl/sharedStrings.xml" {
            let item = format!("<si><t>{}</t></si>", "x".repeat(85));
            *data = format!("<sst>{}</sst>", item.repeat(4_900_000));
        }
    }
    let file = zip_of(&parts);
    drop(parts);
    measure_hostile("490 MB 共享字符串", &file);
}

#[test]
#[ignore = "量耗时用"]
fn big_xls() {
    let Ok(path) = std::env::var("MAGPDF_TABLE_BIG_XLS") else {
        println!("没设 MAGPDF_TABLE_BIG_XLS，跳过");
        return;
    };
    let bytes = std::fs::read(path).unwrap();
    measure("大 xls", &bytes);
}
