//! 测试里用的：往 zip 里写 XML 生成 xlsx，从 [`Table`] 里取结果。

// 每个测试文件只用其中一部分
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::{Cursor, Write};

use magpdf_table::{CellFlag, Table};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

/// 量内存：测试文件里用 `#[global_allocator]` 换上 [`memory::Counting`]，记现在分配了多少、最多到过多少。
pub mod memory {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NOW: AtomicUsize = AtomicUsize::new(0);
    static PEAK: AtomicUsize = AtomicUsize::new(0);

    pub struct Counting;

    // SAFETY: 原样转给系统分配器，只在旁边记数；realloc 走默认实现（alloc 加复制加 dealloc）。
    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let now = NOW.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            PEAK.fetch_max(now, Ordering::Relaxed);
            // SAFETY: 调用方保证 layout 合法。
            unsafe { System.alloc(layout) }
        }

        unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
            NOW.fetch_sub(layout.size(), Ordering::Relaxed);
            // SAFETY: 指针是上面分配的，layout 相同。
            unsafe { System.dealloc(pointer, layout) }
        }
    }

    /// 做一件事，返回结果和做的过程中最多多分配了多少字节。
    pub fn peak_since<T>(work: impl FnOnce() -> T) -> (T, usize) {
        let before = NOW.load(Ordering::Relaxed);
        PEAK.store(before, Ordering::Relaxed);
        let result = work();
        (result, PEAK.load(Ordering::Relaxed).saturating_sub(before))
    }
}

/// 单元格格式（`styles.xml` 里 `cellXfs` 的序号）。
#[derive(Debug, Clone, Copy)]
pub enum Style {
    General = 0,
    /// 内置 14
    Date = 1,
    /// 内置 22
    DateTime = 2,
    /// 内置 20
    Time = 3,
    /// `yyyy"年"m"月"d"日"`
    ChineseDate = 4,
    /// 内置 46 `[h]:mm:ss`
    Duration = 5,
    /// `G/通用格式`
    ChineseGeneral = 6,
    /// `0.0kg`
    Kilograms = 7,
    /// 内置 10 `0.00%`
    Percent = 8,
    /// 内置 4 `#,##0.00`
    Thousands = 9,
    /// `000000`
    Padded = 10,
}

const STYLES: &str = r##"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4">
<numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/>
<numFmt numFmtId="165" formatCode="G/通用格式"/>
<numFmt numFmtId="166" formatCode="0.0kg"/>
<numFmt numFmtId="167" formatCode="000000"/>
</numFmts>
<fonts count="1"><font><sz val="11"/><name val="宋体"/></font></fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs>
<cellXfs count="11">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
<xf numFmtId="14" fontId="0"/>
<xf numFmtId="22" fontId="0"/>
<xf numFmtId="20" fontId="0"/>
<xf numFmtId="164" fontId="0"/>
<xf numFmtId="46" fontId="0"/>
<xf numFmtId="165" fontId="0"/>
<xf numFmtId="166" fontId="0"/>
<xf numFmtId="10" fontId="0"/>
<xf numFmtId="4" fontId="0"/>
<xf numFmtId="167" fontId="0"/>
</cellXfs>
</styleSheet>"##;

/// 一格。
#[derive(Debug, Clone)]
pub enum Value {
    /// 共享字符串
    Text(String),
    /// 共享字符串，富文本分成几段
    Rich(Vec<String>),
    /// 内嵌字符串
    Inline(String),
    Number(f64),
    Styled(f64, Style),
    Bool(bool),
    /// 错误值（`#N/A` 这样的写法）
    Error(String),
    /// 按 ISO 8601 写的日期时间（`t="d"`）
    Iso(String),
    /// 公式和它存着的数
    Formula(String, f64),
    /// 公式和它存着的字
    FormulaText(String, String),
    /// 公式，结果是错误
    FormulaError(String, String),
}

pub fn t(text: &str) -> Value {
    Value::Text(text.to_string())
}

pub fn n(number: f64) -> Value {
    Value::Number(number)
}

#[derive(Debug, Clone)]
pub struct Sheet {
    pub name: String,
    pub state: Option<&'static str>,
    pub cells: BTreeMap<(u32, u32), Value>,
    pub merges: Vec<String>,
}

impl Sheet {
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            state: None,
            cells: BTreeMap::new(),
            merges: Vec::new(),
        }
    }

    pub fn cell(mut self, at: &str, value: Value) -> Self {
        self.cells.insert(position(at), value);
        self
    }

    /// 从 `at` 起往右填字；空串的格子不写。
    pub fn row(mut self, at: &str, texts: &[&str]) -> Self {
        let (row, col) = position(at);
        for (offset, text) in texts.iter().enumerate() {
            if !text.is_empty() {
                self.cells.insert((row, col + offset as u32), t(text));
            }
        }
        self
    }

    pub fn merge(mut self, range: &str) -> Self {
        self.merges.push(range.to_string());
        self
    }

    pub fn hidden(mut self) -> Self {
        self.state = Some("hidden");
        self
    }

    pub fn very_hidden(mut self) -> Self {
        self.state = Some("veryHidden");
        self
    }
}

/// `C5` → (4, 2)
pub fn position(at: &str) -> (u32, u32) {
    let digits = at.find(|c: char| c.is_ascii_digit()).unwrap();
    let col = at[..digits]
        .bytes()
        .fold(0u32, |col, b| col * 26 + u32::from(b - b'A') + 1);
    (at[digits..].parse::<u32>().unwrap() - 1, col - 1)
}

/// (4, 2) → `C5`
pub fn reference(row: u32, col: u32) -> String {
    let mut letters = Vec::new();
    let mut rest = col + 1;
    while rest > 0 {
        rest -= 1;
        letters.push(char::from(b'A' + (rest % 26) as u8));
        rest /= 26;
    }
    format!("{}{}", letters.iter().rev().collect::<String>(), row + 1)
}

pub fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[derive(Debug, Clone, Default)]
pub struct Book {
    pub sheets: Vec<Sheet>,
    pub date1904: bool,
}

impl Book {
    pub fn new(sheets: impl IntoIterator<Item = Sheet>) -> Self {
        Self {
            sheets: sheets.into_iter().collect(),
            date1904: false,
        }
    }

    pub fn date1904(mut self) -> Self {
        self.date1904 = true;
        self
    }

    pub fn parts(&self) -> Vec<(String, String)> {
        let mut shared = Vec::new();
        let mut parts = vec![
            (
                "[Content_Types].xml".to_string(),
                r#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#.to_string(),
            ),
            (
                "_rels/.rels".to_string(),
                r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#.to_string(),
            ),
            ("xl/styles.xml".to_string(), STYLES.to_string()),
        ];

        let mut sheets = String::new();
        let mut rels = String::new();
        for (index, sheet) in self.sheets.iter().enumerate() {
            let id = index + 1;
            let state = sheet
                .state
                .map(|state| format!(r#" state="{state}""#))
                .unwrap_or_default();
            sheets.push_str(&format!(
                r#"<sheet name="{}" sheetId="{id}"{state} r:id="rId{id}"/>"#,
                escape(&sheet.name)
            ));
            rels.push_str(&format!(
                r#"<Relationship Id="rId{id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{id}.xml"/>"#
            ));
            parts.push((
                format!("xl/worksheets/sheet{id}.xml"),
                sheet_xml(sheet, &mut shared),
            ));
        }
        let properties = if self.date1904 {
            r#"<workbookPr date1904="1"/>"#
        } else {
            "<workbookPr/>"
        };
        parts.push((
            "xl/workbook.xml".to_string(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">{properties}<sheets>{sheets}</sheets></workbook>"#
            ),
        ));
        parts.push((
            "xl/_rels/workbook.xml.rels".to_string(),
            format!(
                r#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{rels}</Relationships>"#
            ),
        ));
        let items: String = shared.join("");
        parts.push((
            "xl/sharedStrings.xml".to_string(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="{0}" uniqueCount="{0}">{items}</sst>"#,
                shared.len()
            ),
        ));
        parts
    }

    pub fn build(&self) -> Vec<u8> {
        zip_of(&self.parts())
    }
}

fn text_element(text: &str) -> String {
    format!(r#"<t xml:space="preserve">{}</t>"#, escape(text))
}

fn sheet_xml(sheet: &Sheet, shared: &mut Vec<String>) -> String {
    let mut rows: BTreeMap<u32, String> = BTreeMap::new();
    for (&(row, col), value) in &sheet.cells {
        let at = reference(row, col);
        let mut share = |item: String| {
            shared.push(format!("<si>{item}</si>"));
            format!(r#"<c r="{at}" t="s"><v>{}</v></c>"#, shared.len() - 1)
        };
        let cell = match value {
            Value::Text(text) => share(text_element(text)),
            Value::Rich(runs) => share(
                runs.iter()
                    .map(|run| format!("<r><rPr><b/></rPr>{}</r>", text_element(run)))
                    .collect(),
            ),
            Value::Inline(text) => format!(
                r#"<c r="{at}" t="inlineStr"><is>{}</is></c>"#,
                text_element(text)
            ),
            Value::Number(number) => format!(r#"<c r="{at}"><v>{number}</v></c>"#),
            Value::Styled(number, style) => {
                format!(r#"<c r="{at}" s="{}"><v>{number}</v></c>"#, *style as u32)
            }
            Value::Bool(b) => format!(r#"<c r="{at}" t="b"><v>{}</v></c>"#, u8::from(*b)),
            Value::Error(code) => format!(r#"<c r="{at}" t="e"><v>{}</v></c>"#, escape(code)),
            Value::Iso(when) => format!(r#"<c r="{at}" t="d"><v>{}</v></c>"#, escape(when)),
            Value::Formula(formula, number) => format!(
                r#"<c r="{at}"><f>{}</f><v>{number}</v></c>"#,
                escape(formula)
            ),
            Value::FormulaText(formula, text) => format!(
                r#"<c r="{at}" t="str"><f>{}</f><v>{}</v></c>"#,
                escape(formula),
                escape(text)
            ),
            Value::FormulaError(formula, code) => format!(
                r#"<c r="{at}" t="e"><f>{}</f><v>{}</v></c>"#,
                escape(formula),
                escape(code)
            ),
        };
        rows.entry(row).or_default().push_str(&cell);
    }
    let data: String = rows
        .into_iter()
        .map(|(row, cells)| format!(r#"<row r="{}">{cells}</row>"#, row + 1))
        .collect();
    let merges = if sheet.merges.is_empty() {
        String::new()
    } else {
        let refs: String = sheet
            .merges
            .iter()
            .map(|range| format!(r#"<mergeCell ref="{range}"/>"#))
            .collect();
        format!(
            r#"<mergeCells count="{}">{refs}</mergeCells>"#,
            sheet.merges.len()
        )
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>{data}</sheetData>{merges}</worksheet>"#
    )
}

pub fn zip_of<N: AsRef<str>, D: AsRef<[u8]>>(parts: &[(N, D)]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, data) in parts {
        zip.start_file(name.as_ref(), options).unwrap();
        zip.write_all(data.as_ref()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// 把部件解开后的大小改写成 `size`（目录和部件开头都改，读的时候对得上）。
pub fn declare_size(mut zip: Vec<u8>, name: &str, size: u32) -> Vec<u8> {
    // (签名, 名字长度在哪儿, 名字从哪儿起, 解开后的大小在哪儿)
    for (signature, length, start, field) in
        [(b"PK\x01\x02", 28, 46, 24), (b"PK\x03\x04", 26, 30, 22)]
    {
        let at = (0..zip.len() - start)
            .find(|&at| {
                zip[at..].starts_with(signature)
                    && zip[at + start..].starts_with(name.as_bytes())
                    && usize::from(u16::from_le_bytes([zip[at + length], zip[at + length + 1]]))
                        == name.len()
            })
            .expect("压缩包里没有这个部件");
        zip[at + field..at + field + 4].copy_from_slice(&size.to_le_bytes());
    }
    zip
}

pub fn names(table: &Table) -> Vec<&str> {
    table.columns.iter().map(|c| c.name.as_str()).collect()
}

pub fn letters(table: &Table) -> Vec<&str> {
    table.columns.iter().map(|c| c.letter.as_str()).collect()
}

/// 每个数据行：（行号，各列的字）。
pub fn rows(table: &Table) -> Vec<(u32, Vec<&str>)> {
    table
        .rows
        .iter()
        .map(|row| (row.number, row.cells.iter().map(String::as_str).collect()))
        .collect()
}

/// 所有有话要说的格子：（行号，第几列，怎么了）。
pub fn flags(table: &Table) -> Vec<(u32, usize, CellFlag)> {
    table
        .rows
        .iter()
        .flat_map(|row| {
            row.flags
                .iter()
                .map(|(col, flag)| (row.number, *col, flag.clone()))
        })
        .collect()
}
