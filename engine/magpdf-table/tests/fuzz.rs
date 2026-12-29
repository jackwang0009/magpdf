//! 乱来的输入：拿各种种子按固定的随机数种子变异（改字节、截短、拼接；xlsx 改里面的 XML，xls 按记录改），
//! 每次都要在 1 秒内回来、不 panic、内存有界。
//!
//! 默认两万次（一分钟以内）。想多跑：`MAGPDF_TABLE_FUZZ=200000`；换随机种子：`MAGPDF_TABLE_FUZZ_SEED=…`。
//! 第三方库里的 panic（`read` 接住了，报“文件内容不对”）按位置统计、打印出来；我们自己代码里的 panic 算失败。

// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use common::memory::{Counting, peak_since};
use common::{Book, Sheet, Style, Value, n, t, zip_of};
use magpdf_table::{TableError, read};

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// 每一次最多多分配这么多（种子和变异出来的文件都只有几十 KB）。
const MEMORY_MAX: usize = 200 << 20;
const TIME_MAX: Duration = Duration::from_secs(1);

/// 可重现的随机数（xorshift64*）。
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit.max(1) as u64) as usize
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }
}

/// 在任意字节上改几处。
fn mutate(random: &mut Random, seed: &[u8], other: &[u8]) -> Vec<u8> {
    let mut bytes = seed.to_vec();
    for _ in 0..=random.below(4) {
        if bytes.is_empty() {
            bytes.extend_from_slice(other);
            bytes.push(0);
        }
        let at = random.below(bytes.len());
        let length = 1 + random.below(64);
        let end = (at + length).min(bytes.len());
        match random.below(7) {
            0 => {
                for _ in 0..=random.below(8) {
                    let at = random.below(bytes.len());
                    bytes[at] ^= 1 << random.below(8);
                }
            }
            1 => bytes.truncate(at),
            2 => {
                let from = random.below(other.len());
                let piece = &other[from..(from + length).min(other.len())];
                bytes.splice(at..at, piece.iter().copied());
            }
            3 => {
                let piece = bytes[at..end].to_vec();
                let times = 1 + random.below(16);
                bytes.splice(at..at, piece.repeat(times));
            }
            4 => {
                bytes.drain(at..end);
            }
            5 => {
                // 长度、行号、偏移常见的边界值
                let value: u32 =
                    *random.pick(&[0, 1, 0x7F, 0xFF, 0x100, 0x7FFF, 0xFFFF, 0x10_0000, u32::MAX]);
                for (byte, new) in bytes[at..].iter_mut().zip(value.to_le_bytes()) {
                    *byte = new;
                }
            }
            _ => {
                let text: &[u8] = random.pick(&[
                    &b"\""[..],
                    b",",
                    b";",
                    b"\t",
                    b"\r\n",
                    b"<",
                    b">",
                    b"&#0;",
                    b"</row>",
                    b"<mergeCell ref=\"A1:XFD1048576\"/>",
                    b" r=\"XFD1048576\"",
                    b" s=\"99\"",
                    b" t=\"s\"",
                    b"<v>-1</v>",
                    b"<v>1e999</v>",
                    b"<si/>",
                ]);
                bytes.splice(at..at, text.iter().copied());
            }
        }
    }
    bytes
}

/// xlsx 的种子：改其中一个部件的 XML，再打包。
fn mutate_part(random: &mut Random, parts: &[(String, String)]) -> Vec<u8> {
    let chosen = random.below(parts.len());
    let other = random.pick(parts).1.clone();
    let parts: Vec<(&str, Vec<u8>)> = parts
        .iter()
        .enumerate()
        .map(|(index, (name, data))| {
            let data = if index == chosen {
                mutate(random, data.as_bytes(), other.as_bytes())
            } else {
                data.clone().into_bytes()
            };
            (name.as_str(), data)
        })
        .collect();
    zip_of(&parts)
}

/// 按记录改 xls 的工作簿流：改一条的内容、类型，删掉、复制、挪动。
fn mutate_records(random: &mut Random, stream: &[u8]) -> Vec<u8> {
    let mut records = Vec::new();
    let mut at = 0;
    while at + 4 <= stream.len() {
        let size = usize::from(u16::from_le_bytes([stream[at + 2], stream[at + 3]]));
        let end = (at + 4 + size).min(stream.len());
        records.push((
            u16::from_le_bytes([stream[at], stream[at + 1]]),
            stream[at + 4..end].to_vec(),
        ));
        at = end;
    }
    for _ in 0..=random.below(3) {
        let at = random.below(records.len());
        match random.below(6) {
            0 | 1 => {
                let data = records[at].1.clone();
                let other = records[random.below(records.len())].1.clone();
                records[at].1 = mutate(random, &data, &other);
            }
            2 => {
                records[at].0 = *random.pick(&[
                    0x0006, 0x000A, 0x0017, 0x0018, 0x0022, 0x002F, 0x003C, 0x0042, 0x0085, 0x00BD,
                    0x00E0, 0x00E5, 0x00FC, 0x00FD, 0x0203, 0x0204, 0x0205, 0x0207, 0x027E, 0x041E,
                    0x0809,
                ]);
            }
            3 => {
                records.remove(at);
            }
            4 => {
                let record = records[at].clone();
                let times = 1 + random.below(200);
                for _ in 0..times {
                    records.insert(at, record.clone());
                }
            }
            _ => {
                let record = records.remove(at);
                records.insert(random.below(records.len()), record);
            }
        }
        if records.is_empty() {
            break;
        }
    }
    let mut stream = Vec::new();
    for (kind, data) in records {
        let data = &data[..data.len().min(0xFFFF)];
        stream.extend_from_slice(&kind.to_le_bytes());
        stream.extend_from_slice(&(data.len() as u16).to_le_bytes());
        stream.extend_from_slice(data);
    }
    stream
}

fn workbook_stream(xls: &[u8]) -> Vec<u8> {
    let mut file = cfb::CompoundFile::open(Cursor::new(xls)).unwrap();
    let mut stream = Vec::new();
    file.open_stream("/Workbook")
        .unwrap()
        .read_to_end(&mut stream)
        .unwrap();
    stream
}

fn ole(stream: &[u8]) -> Vec<u8> {
    let mut file = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
    let mut workbook = file.create_stream("/Workbook").unwrap();
    workbook.write_all(stream).unwrap();
    workbook.flush().unwrap();
    drop(workbook);
    file.flush().unwrap();
    file.into_inner().into_inner()
}

fn xlsx_seed() -> Book {
    Book::new([
        Sheet::new("清单")
            .row("A1", &["出货清单"])
            .merge("A1:D1")
            .row("A2", &["品名", "数量", "日期", "备注"])
            .cell("A3", t("甲"))
            .merge("A3:A5")
            .cell("B3", n(12.0))
            .cell("C3", Value::Styled(46_385.5, Style::DateTime))
            .cell("D3", Value::Formula("1+1".into(), 2.0))
            .cell("B4", Value::FormulaText("A1".into(), "字".into()))
            .cell("C4", Value::FormulaError("1/0".into(), "#DIV/0!".into()))
            .cell("D4", Value::Bool(true))
            .cell("B5", Value::Inline("内嵌".into()))
            .cell("C5", Value::Rich(vec!["富".into(), "文本".into()]))
            .cell("D5", Value::Error("#N/A".into())),
        Sheet::new("隐藏").row("A1", &["x", "y"]).hidden(),
        Sheet::new("别的").row("C7", &["a", "b", "c"]),
    ])
}

/// `read` 里面捕到的 panic 在哪儿。
static PANICS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static READING: AtomicBool = AtomicBool::new(false);

#[test]
fn mutated_files_are_refused_or_read_quickly_without_panicking() {
    let count: usize = std::env::var("MAGPDF_TABLE_FUZZ")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(20_000);
    let seed: u64 = std::env::var("MAGPDF_TABLE_FUZZ_SEED")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0x1234_5678_9ABC_DEF1);

    // `read` 里面的 panic 只记位置；测试自己的断言照常打印
    let usual = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if !READING.load(Ordering::Relaxed) {
            return usual(info);
        }
        let place = info
            .location()
            .map(|at| format!("{}:{}", at.file(), at.line()))
            .unwrap_or_default();
        PANICS.lock().unwrap().push(place);
    }));

    let csv = "品名,数量,备注\n\"甲\",1,\"a,\"\"b\"\"\n换行\"\n=\"001\",2,\n\n乙;3\t4\n".as_bytes();
    let gbk = encoding_rs::GB18030
        .encode("品名\t数量\n甲\t1\n")
        .0
        .into_owned();
    let utf16: Vec<u8> = [0xFF, 0xFE]
        .into_iter()
        .chain(
            "品名;数量\n甲;1\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        )
        .collect();
    let book = xlsx_seed();
    let xlsx = book.build();
    let parts = book.parts();
    let basic: &[u8] = include_bytes!("data/basic.xls");
    let containers: [&[u8]; 8] = [
        csv,
        &gbk,
        &utf16,
        &xlsx,
        basic,
        include_bytes!("data/date1904.xls"),
        include_bytes!("data/corners.xls"),
        include_bytes!("data/encrypted.xlsx"),
    ];
    let streams: Vec<Vec<u8>> = containers[4..7]
        .iter()
        .map(|xls| workbook_stream(xls))
        .collect();

    let mut random = Random(seed);
    let mut outcomes: BTreeMap<&str, usize> = BTreeMap::new();
    let mut panics: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let (mut slowest, mut biggest) = (Duration::ZERO, 0);
    let started = Instant::now();
    for index in 0..count {
        let input = match index % 4 {
            0 => {
                let seed = *random.pick(&containers);
                let other = *random.pick(&containers);
                mutate(&mut random, seed, other)
            }
            1 => mutate_part(&mut random, &parts),
            2 => {
                let stream = random.pick(&streams);
                ole(&mutate_records(&mut random, stream))
            }
            _ => {
                let seed = *random.pick(&containers[..3]);
                let other = *random.pick(&containers[..3]);
                mutate(&mut random, seed, other)
            }
        };
        // 大多数时候自己挑工作表、找表头：指定的名字、行号多半直接被拒
        let sheet = match random.below(10) {
            0 => Some("清单"),
            1 => Some("合并"),
            _ => None,
        };
        let header = match random.below(10) {
            0 => Some(1),
            1 => Some(2),
            2 => Some(*random.pick(&[0, 3, 70_000])),
            _ => None,
        };

        let start = Instant::now();
        READING.store(true, Ordering::Relaxed);
        let (result, memory) = peak_since(|| read(&input, sheet, header));
        READING.store(false, Ordering::Relaxed);
        let took = start.elapsed();

        for place in PANICS.lock().unwrap().drain(..) {
            let entry = panics.entry(place).or_insert((0, index));
            entry.0 += 1;
        }
        assert!(took < TIME_MAX, "第 {index} 次用了 {took:?}（种子 {seed}）");
        assert!(
            memory < MEMORY_MAX,
            "第 {index} 次多分配了 {memory} 字节（种子 {seed}）"
        );
        slowest = slowest.max(took);
        biggest = biggest.max(memory);
        let outcome = match result {
            Ok(_) => "读出来了",
            Err(TableError::Damaged(_)) => "坏了",
            Err(TableError::Unsupported(_)) => "不支持",
            Err(TableError::Password) => "有密码",
            Err(TableError::TooLarge) => "太大",
            Err(TableError::Empty) => "空",
            Err(TableError::NoSuchSheet(_)) => "没有这个表",
            Err(TableError::HeaderRow(_)) => "表头行不对",
        };
        *outcomes.entry(outcome).or_default() += 1;
    }
    println!(
        "{count} 次，共 {:?}，最慢一次 {slowest:?}，单次最多分配 {} KB",
        started.elapsed(),
        biggest >> 10
    );
    println!("结果：{outcomes:?}");
    for (place, (times, first)) in &panics {
        println!("panic {times} 次，第一次在第 {first} 次：{place}");
    }
    assert!(
        !panics.keys().any(|place| place.contains("magpdf-table")),
        "我们自己的代码 panic 了"
    );
}
