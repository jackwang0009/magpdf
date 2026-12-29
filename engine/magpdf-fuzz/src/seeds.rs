//! 种子：自制样本库（`tests/corpus/synthetic/`）里的小文件、从里面取出的内容流和对象，加上几份手写的。
//! `tests/fuzz/<目标>/` 里放修好的问题的输入，[`all`] 把它们排在最前面。

use std::io::{Cursor, Write};
use std::path::Path;

use magpdf_content::content::Content;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::{PdfDocument, encode_flate, write_object};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::{MAX_INPUT, Target, repo_root};

/// 一个目标的全部种子：回归输入在前。
pub fn all(target: &Target) -> Vec<Vec<u8>> {
    let mut seeds = regressions(target.name);
    seeds.extend((target.seeds)());
    seeds
}

/// `tests/fuzz/<目标>/` 里的回归输入（`.md` 说明除外）。
pub fn regressions(target: &str) -> Vec<Vec<u8>> {
    files_in(&repo_root().join("tests/fuzz").join(target), |path| {
        path.extension().is_none_or(|ext| ext != "md")
    })
}

fn files_in(dir: &Path, keep: impl Fn(&Path) -> bool) -> Vec<Vec<u8>> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths: Vec<_> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && keep(path))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .filter_map(|path| std::fs::read(path).ok())
        .filter(|bytes| bytes.len() <= MAX_INPUT)
        .collect()
}

/// 自制样本库里不超过 [`MAX_INPUT`] 的 PDF。
pub fn pdf_files() -> Vec<Vec<u8>> {
    let mut seeds = files_in(&repo_root().join("tests/corpus/synthetic"), |path| {
        path.extension().is_some_and(|ext| ext == "pdf")
    });
    seeds.push(MINIMAL_PDF.to_vec());
    seeds
}

/// 最小的一页 PDF：一条内容流画一个方块、写一个字。
const MINIMAL_PDF: &[u8] = b"%PDF-1.7
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >> endobj
4 0 obj << /Length 44 >> stream
0 0 1 rg 10 10 50 50 re f BT /F1 12 Tf ET
endstream endobj
trailer << /Root 1 0 R /Size 5 >>
%%EOF
";

/// 手写的内容流：路径、文字、图像、表单、内联图像、剪切、嵌套的 `q`/`Q`。
const STREAMS: &[&[u8]] = &[
    b"q 1 0 0 1 5 5 cm 0 0 10 10 re f Q BT /F1 12 Tf (a) Tj ET",
    b"0 0 1 rg 10 10 50 50 re f 1 0 0 RG 2 w 0 0 m 100 100 l S",
    b"q 0 0 100 100 re W n /Im0 Do Q q 2 0 0 2 0 0 cm /Fm0 Do Q",
    b"BT /F1 10 Tf 1 0 0 1 20 700 Tm [(Hello) -200 (World)] TJ T* (x) ' ET",
    b"q BI /W 2 /H 2 /BPC 8 /CS /RGB ID \x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b EI Q",
    b"/GS0 gs /CS0 cs 0.2 0.4 0.6 sc 0 0 m 10 0 l 10 10 l h f* /Sh0 sh",
    b"BT /T3 12 Tf (a) Tj ET q /P0 scn 0 0 10 10 re B Q",
    b"q q q 0 0 1 1 re f Q Q Q 1 0 0 1 0 0 cm",
];

/// 内容流目标的种子：前 4 个字节选修改（见 [`crate::targets::content_rewrite`]），后面是内容流。
pub fn content_streams() -> Vec<Vec<u8>> {
    let mut streams: Vec<Vec<u8>> = STREAMS.iter().map(|s| s.to_vec()).collect();
    for file in pdf_files() {
        let Ok(doc) = PdfDocument::load(file) else {
            continue;
        };
        for info in walk_pages(&doc).iter().flatten().take(2) {
            let content = Content::read(&doc, &info.contents);
            if !content.data.is_empty() && content.data.len() <= MAX_INPUT - 4 {
                streams.push(content.data);
            }
        }
    }
    streams
        .into_iter()
        .enumerate()
        .map(|(i, stream)| {
            let mut seed = vec![i as u8 % 3, 0, 10, 0xEC];
            seed.extend(stream);
            seed
        })
        .collect()
}

/// 对象目标的种子：手写的几个，加上样本库里各个对象写出来的样子。
pub fn pdf_objects() -> Vec<Vec<u8>> {
    let mut seeds: Vec<Vec<u8>> = [
        &b"<< /Type /Page /MediaBox [0 0 612 792] /Rotate 90 /Annots [1 0 R 2 0 R] >>"[..],
        b"[1 -2 3.5 .25 -.75 1e3 (str\\)ing) <48656c6c6f> /N#61me true false null]",
        b"(nested (paren) \\053 \\n \\\r\n text)",
        b"<< /A << /B << /C [[[]]] >> >> /D 4294967296 /E -0 >>",
        b"/Name#20With#23Escapes",
        b"<4 8 6 5 6c>",
    ]
    .iter()
    .map(|s| s.to_vec())
    .collect();
    for file in pdf_files().into_iter().take(20) {
        let Ok(doc) = PdfDocument::load(file) else {
            continue;
        };
        for (number, _, _) in doc.live_entries().into_iter().take(10) {
            if let Some(object) = doc.object(number) {
                let mut bytes = Vec::new();
                write_object(&mut bytes, &object);
                if bytes.len() <= 4096 {
                    seeds.push(bytes);
                }
            }
        }
    }
    seeds
}

/// 过滤器目标的种子：前 2 个字节选过滤器（见 [`crate::targets::filters`]），后面是数据。
pub fn filter_data() -> Vec<Vec<u8>> {
    let text = b"0 0 1 rg 10 10 50 50 re f BT /F1 12 Tf (Hello) Tj ET".to_vec();
    let bodies = [
        encode_flate(&text),
        b"48656C6C6F20776F726C64>".to_vec(),
        b"87cURD]i,\"Ebo80~>".to_vec(),
        vec![2, b'a', b'b', b'c', 253, b'x', 128],
        vec![0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01],
        text.clone(),
        Vec::new(),
        // PDFium 测试集 hello_world_brotli 的内容流（BSD-3-Clause），过滤器是 [/ASCII85Decode /BrotliDecode]
        b")c6U.*/CeGjP!eUoW?7+QLZtts4^Yb+d<AVStLHH+JAcF3W0^A\"r7abEOe*FhG.`aHC8C'9p_mb75CJ9\n\
          C3rDErhg/+~>"
            .to_vec(),
    ];
    // 前两个字节 137、50 选出 [ASCII85, Brotli]，预测器参数取 1（不做预测）
    let specs: [[u8; 2]; 8] = [
        [0, 0],
        [4, 0],
        [6, 0],
        [8, 0],
        [2, 0],
        [0x80, 4],
        [0, 1],
        [137, 50],
    ];
    specs
        .iter()
        .zip(bodies)
        .map(|(spec, body)| {
            let mut seed = spec.to_vec();
            seed.extend(body);
            seed
        })
        .collect()
}

/// 组件参数目标的种子：`tests/components/param-checks.json` 里的每组参数，加几段 QR 码和条码的内容。
pub fn component_values() -> Vec<Vec<u8>> {
    let mut seeds = vec![
        b"SAMPLE-QR-0001".to_vec(),
        "提单号\n第二行".as_bytes().to_vec(),
        b"(00)123456789012345675".to_vec(),
        b"(01)09501101530003(17)261231(10)AB-12".to_vec(),
        b"5901234123457".to_vec(),
    ];
    let path = repo_root().join("tests/components/param-checks.json");
    if let Ok(text) = std::fs::read(path)
        && let Ok(cases) = serde_json::from_slice::<serde_json::Value>(&text)
    {
        for case in cases["cases"].as_array().into_iter().flatten() {
            if let Ok(bytes) = serde_json::to_vec(&case["values"]) {
                seeds.push(bytes);
            }
        }
    }
    seeds
}

/// 协议消息目标的种子：几条典型的请求、通知和应答。
pub fn ipc_messages() -> Vec<Vec<u8>> {
    [
        &br#"{"jsonrpc":"2.0","id":1,"method":"session.hello","params":{"protocol":1,"sessionId":"s","recoveryFile":null}}"#[..],
        br#"{"jsonrpc":"2.0","id":2,"method":"comp.place","params":{"docId":1,"baseVersion":3,"pageId":0,"type":"qr","params":{"content":"A","size":1.4,"ecLevel":"M"},"at":[10,20]}}"#,
        br#"{"jsonrpc":"2.0","id":3,"method":"edit.transform","params":{"docId":1,"baseVersion":0,"pageId":0,"objIds":["0:1"],"matrix":[1,0,0,1,5,5]}}"#,
        br#"{"jsonrpc":"2.0","id":4,"method":"session.configure","params":{"historyLimit":20,"recoveryIntervalSec":60}}"#,
        br#"{"jsonrpc":"2.0","method":"doc.changed","params":{"docId":1,"version":4}}"#,
        br#"{"jsonrpc":"2.0","id":5,"error":{"code":3005,"message":"x","data":null}}"#,
        br#"{"jsonrpc":"2.0","id":6,"result":true}"#,
        br#"{"jsonrpc":"2.0","id":7,"method":"text.names","params":{"docId":1,"pageId":0}}"#,
    ]
    .iter()
    .map(|s| s.to_vec())
    .collect()
}

/// 读表格目标的种子：几种分隔符文本、一个小 xlsx 和它的工作表内容、`magpdf-table` 测试里的 xls 和有密码的
/// xlsx。
pub fn table_files() -> Vec<Vec<u8>> {
    let utf16: Vec<u8> = [0xFF, 0xFE]
        .into_iter()
        .chain(
            "品名;数量\r\n甲;1\r\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        )
        .collect();
    let mut seeds: Vec<Vec<u8>> = [
        "PO 号,箱号,件数\r\nP-1,CT001,2\r\nP-2,\"a,\"\"b\"\"\",1\r\n".as_bytes(),
        "装箱单\n\n品名;数量;备注\n\"甲\n乙\";1,200;=\"001\"\n\n".as_bytes(),
        // 中文 Windows 的 Excel 存的 csv：GBK 的“品名\t数量\n甲\t1\n”
        b"\xc6\xb7\xc3\xfb\t\xca\xfd\xc1\xbf\n\xbc\xd7\t1\n",
        include_bytes!("../../magpdf-table/tests/data/basic.xls"),
        include_bytes!("../../magpdf-table/tests/data/date1904.xls"),
        include_bytes!("../../magpdf-table/tests/data/corners.xls"),
        include_bytes!("../../magpdf-table/tests/data/encrypted.xlsx"),
    ]
    .iter()
    .map(|seed| seed.to_vec())
    .collect();
    seeds.push(utf16);
    seeds.push(xlsx_with_sheet(SHEET));
    seeds.push(SHEET.to_vec());
    seeds
}

/// 工作表的内容：合并的格子、共享字符串、行内字符串、公式（结果、错误）、日期、逻辑值、很长的整数。
const SHEET: &[u8] = br##"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D5"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c><c r="C2" t="inlineStr"><is><t>date</t></is></c></row><row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>12</v></c><c r="C3" s="1"><v>46385.5</v></c><c r="D3"><f>1+1</f><v>2</v></c></row><row r="4"><c r="B4" t="str"><f>A1</f><v>text</v></c><c r="C4" t="e"><f>1/0</f><v>#DIV/0!</v></c><c r="D4" t="b"><v>1</v></c></row><row r="5"><c r="B5"><v>1234567890123456789</v></c><c r="C5" t="e"><v>#N/A</v></c></row></sheetData><mergeCells count="2"><mergeCell ref="A1:D1"/><mergeCell ref="A3:A5"/></mergeCells></worksheet>"##;

/// 把 `sheet` 当作唯一一个工作表的内容装进一个最小的 xlsx。不压缩：改一个字节就改到解析器看的内容。
pub fn xlsx_with_sheet(sheet: &[u8]) -> Vec<u8> {
    let parts: [(&str, &[u8]); 7] = [
        (
            "[Content_Types].xml",
            br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
        ),
        (
            "_rels/.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        ),
        (
            "xl/workbook.xml",
            br#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr/><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
        ),
        (
            "xl/styles.xml",
            br#"<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>"#,
        ),
        (
            "xl/sharedStrings.xml",
            br#"<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4"><si><t>list</t></si><si><t xml:space="preserve">PO </t></si><si><r><t>QT</t></r><r><t>Y</t></r></si><si><t>a&amp;b</t></si></sst>"#,
        ),
        ("xl/worksheets/sheet1.xml", sheet),
    ];
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, data) in parts {
        if zip.start_file(name, stored).is_err() || zip.write_all(data).is_err() {
            return Vec::new();
        }
    }
    zip.finish().map(Cursor::into_inner).unwrap_or_default()
}
