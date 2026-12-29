//! 各个目标的入口。对任何输入都不能 panic；里面的断言是要守住的性质，断言失败就是找到了问题。
//!
//! 输入大小由调用方限制（libFuzzer 用 `-max_len`，[`crate::fuzz`] 用 [`crate::MAX_INPUT`]）。

use std::collections::BTreeMap;

use magpdf_components::amount_words;
use magpdf_components::barcode::{self, Drawing, Settings, Symbology};
use magpdf_components::params::{self, Value as ParamValue};
use magpdf_components::qr;
use magpdf_components::template::{self, Vars};
use magpdf_content::content::Content;
use magpdf_content::map::resources::{ExtGState, FontLookup, XObjectKind};
use magpdf_content::map::{Detail, ObjKind, PageMap, Resources, map_content, map_page};
use magpdf_content::pdf::lexer::Lexer;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::{
    PdfDict, PdfDocument, PdfObject, apply_filter_chain, decode_like_pdfium_checked, encode_flate,
    write_object,
};
use magpdf_content::rewrite::{
    EditSet, EditTarget, PageUpdate, plan_page, save_full_rewrite, save_incremental, save_reachable,
};
use magpdf_ipc::frame::Incoming;
use magpdf_ipc::messages as m;
use serde_json::Value as Json;

use crate::seeds;

/// 一份文件里最多看多少个对象、多少页（输入很小，主要防止退化成很慢的输入）。
const MAX_OBJECTS: usize = 2_000;
const MAX_PAGES: usize = 16;

/// 读文件：交叉引用（表、流、损坏时重建）、对象流、过滤器、页树、每页内容流的对应。
pub fn pdf_document(data: &[u8]) {
    let Ok(doc) = PdfDocument::load(data.to_vec()) else {
        return;
    };
    let _ = doc.root();
    let _ = doc.trailer_dict();
    for (number, _, _) in doc.live_entries().into_iter().take(MAX_OBJECTS) {
        if let Some(PdfObject::Stream(stream)) = doc.object(number) {
            let _ = doc.decode_stream_checked(&stream);
        }
        let _ = doc.can_replace_in_place(number);
    }
    for info in walk_pages(&doc).iter().flatten().take(MAX_PAGES) {
        let map = map_page(&doc, info);
        // 没有修改时，重写的结果就是原来的字节
        if let Ok(out) = plan_page(&map, &EditSet::default()) {
            assert!(!out.changed, "没有修改却说改了");
            assert_eq!(out.data, map.content.data, "没有修改时字节变了");
        }
    }
}

/// 内容流解释时用的资源：按名字的前缀猜，覆盖图像、表单、渐变、颜色空间和 Type3 字体几条路。
#[derive(Debug)]
pub struct GuessedResources;

impl Resources for GuessedResources {
    fn xobject(&self, name: &[u8]) -> XObjectKind {
        if name.starts_with(b"Im") {
            XObjectKind::Image
        } else if name.starts_with(b"Fm") {
            XObjectKind::Form
        } else if name.starts_with(b"X") {
            XObjectKind::Other
        } else {
            XObjectKind::Missing
        }
    }
    fn shading(&self, name: &[u8]) -> bool {
        name.starts_with(b"Sh")
    }
    fn font(&self, name: &[u8]) -> FontLookup {
        match name.first() {
            Some(b'T') => FontLookup::Loaded { type3: true },
            Some(b'B') => FontLookup::Failed,
            Some(b'F') => FontLookup::Loaded { type3: false },
            _ => FontLookup::Stock,
        }
    }
    fn ext_gstate(&self, name: &[u8]) -> Option<ExtGState> {
        name.starts_with(b"GS").then(ExtGState::default)
    }
    fn colorspace(&self, name: &[u8]) -> Option<Option<u32>> {
        match name {
            b"CS0" => Some(Some(3)),
            b"CS1" => Some(Some(1)),
            b"CS2" => Some(Some(4)),
            b"CSP" => Some(None),
            _ => None,
        }
    }
    fn pattern(&self, name: &[u8]) -> bool {
        name.starts_with(b"P")
    }
}

/// 看得见的对象：（下标，种类）。不可见的文字（`3 Tr`，Type3 不看渲染模式）不算——
/// 删掉一段后面还有文字接着写的显示时，重写把它改成不可见而不是去掉；移动它时多显示一遍不可见的。
fn visible(map: &PageMap) -> Vec<(usize, ObjKind)> {
    map.objects
        .iter()
        .enumerate()
        .filter(|(_, object)| match &object.detail {
            Detail::Text(text) => text.type3 || text.render_mode != 3,
            _ => true,
        })
        .map(|(index, object)| (index, object.kind))
        .collect()
}

fn kinds(objects: &[(usize, ObjKind)]) -> Vec<ObjKind> {
    objects.iter().map(|(_, kind)| *kind).collect()
}

/// 内容流的重写（生成器，方案 5.1）：前 4 个字节选修改，其余是内容流。
///
/// 要守住的性质：没有修改时字节不变；写得出来的修改，重新解释之后看得见的对象一个不多一个不少，
/// 删掉的那个没了，其余对象的种类和顺序不变。
pub fn content_rewrite(data: &[u8]) {
    let (spec, stream) = data.split_at(data.len().min(4));
    let map = map_content(Content::from_single(1, stream.to_vec()), &GuessedResources);
    if let Ok(out) = plan_page(&map, &EditSet::default()) {
        assert!(!out.changed, "没有修改却说改了");
        assert_eq!(out.data, stream, "没有修改时字节变了");
    }
    if map.objects.is_empty() || spec.len() < 4 {
        return;
    }
    let index = usize::from(spec[1]) % map.objects.len();
    let dx = f64::from(i8::from_le_bytes([spec[2]]));
    let dy = f64::from(i8::from_le_bytes([spec[3]])) / 4.0;
    let target = match spec[0] % 3 {
        0 => EditTarget::Delete,
        1 => EditTarget::Move {
            dx,
            dy,
            bounds: None,
        },
        _ => EditTarget::Recolor {
            r: f64::from(spec[2]) / 255.0,
            g: f64::from(spec[3]) / 255.0,
            b: 0.5,
        },
    };
    let edits = EditSet {
        edits: BTreeMap::from([(index, target.clone())]),
    };
    let Ok(out) = plan_page(&map, &edits) else {
        return;
    };
    let again = map_content(Content::from_single(1, out.data.clone()), &GuessedResources);
    let mut expected = visible(&map);
    if target == EditTarget::Delete {
        expected.retain(|(i, _)| *i != index);
    }
    assert_eq!(
        kinds(&visible(&again)),
        kinds(&expected),
        "{target:?} 第 {index} 个对象之后，对象变了；重写结果：{:?}",
        String::from_utf8_lossy(&out.data)
    );
    // 重写的结果再重写一次（不改）还是它自己
    if let Ok(same) = plan_page(&again, &EditSet::default()) {
        assert_eq!(same.data, out.data);
    }
}

/// 对象的读写：读得出来的对象，写出去再读回来，写出的字节不再变（写法是稳定的）。
pub fn pdf_object(data: &[u8]) {
    let Ok(object) = Lexer::new(data).read_object() else {
        return;
    };
    let mut first = Vec::new();
    write_object(&mut first, &object);
    let again = Lexer::new(&first).read_object();
    let Ok(again) = again else {
        panic!("写出的对象读不回来：{:?}", String::from_utf8_lossy(&first));
    };
    let mut second = Vec::new();
    write_object(&mut second, &again);
    assert_eq!(
        String::from_utf8_lossy(&first),
        String::from_utf8_lossy(&second),
        "写出的对象再写一遍变了"
    );
    if !matches!(object, PdfObject::Real(_)) && !contains_real(&object) {
        assert_eq!(again, object, "不含实数的对象应当原样读回");
    }
}

fn contains_real(object: &PdfObject) -> bool {
    match object {
        PdfObject::Real(_) => true,
        PdfObject::Array(items) => items.iter().any(contains_real),
        PdfObject::Dict(dict) => dict.iter().any(|(_, value)| contains_real(value)),
        PdfObject::Stream(stream) => stream.dict.iter().any(|(_, value)| contains_real(value)),
        _ => false,
    }
}

/// 保存：读得出来的文件，整份重写、只留用得到的对象、增量写进一页的修改，结果都要读得回来。
pub fn pdf_save(data: &[u8]) {
    let Ok(doc) = PdfDocument::load(data.to_vec()) else {
        return;
    };
    let had_root = doc.root().is_some();
    let full = save_full_rewrite(&doc);
    let Ok(rewritten) = PdfDocument::load(full) else {
        panic!("整份重写之后读不回来");
    };
    assert_eq!(
        rewritten.root().is_some(),
        had_root,
        "整份重写之后根对象没了"
    );

    let compacted = save_reachable(&doc);
    assert!(
        PdfDocument::load(compacted.bytes).is_ok(),
        "只留用得到的对象之后读不回来"
    );

    let pages = walk_pages(&doc);
    let Some(first) = pages.iter().flatten().next() else {
        return;
    };
    let map = map_page(&doc, first);
    let Some(index) = (0..map.objects.len()).next() else {
        return;
    };
    let edits = EditSet {
        edits: BTreeMap::from([(
            index,
            EditTarget::Move {
                dx: 3.0,
                dy: -2.0,
                bounds: None,
            },
        )]),
    };
    let Ok(out) = plan_page(&map, &edits) else {
        return;
    };
    let update = PageUpdate {
        index: first.index,
        segments: out.segments,
    };
    let Ok(saved) = save_incremental(&doc, &pages, &[update], data.len().is_multiple_of(2)) else {
        return;
    };
    let Ok(reloaded) = PdfDocument::load(saved.bytes) else {
        panic!("增量保存之后读不回来");
    };
    assert_eq!(
        walk_pages(&reloaded).len(),
        pages.len(),
        "增量保存之后页数变了"
    );
}

/// 过滤器：前 2 个字节选过滤器和参数，其余是数据。Flate 压缩再解压要得到原数据。
pub fn filters(data: &[u8]) {
    let (spec, body) = data.split_at(data.len().min(2));
    assert_eq!(
        apply_filter_chain(
            &encode_flate(body),
            Some(&PdfObject::Name(b"FlateDecode".to_vec())),
            None
        )
        .ok()
        .as_deref(),
        Some(body),
        "Flate 压缩再解压对不上"
    );
    let names: &[&[u8]] = &[
        b"FlateDecode",
        b"Fl",
        b"LZWDecode",
        b"LZW",
        b"ASCIIHexDecode",
        b"AHx",
        b"ASCII85Decode",
        b"A85",
        b"RunLengthDecode",
        b"RL",
        b"DCTDecode",
        b"BrotliDecode",
        b"Crypt",
    ];
    let pick = |byte: u8| PdfObject::Name(names[usize::from(byte) % names.len()].to_vec());
    let (a, b) = match spec {
        [a, b] => (*a, *b),
        _ => (0, 0),
    };
    let filter = if a & 0x80 == 0 {
        pick(a)
    } else {
        PdfObject::Array(vec![pick(a), pick(b)])
    };
    // 预测器参数：Predictor、Colors、BitsPerComponent、Columns 取几个边界值
    let parms = PdfObject::Dict(PdfDict::from_entries([
        (
            b"Predictor".to_vec(),
            PdfObject::Int([1, 2, 10, 12, 15][usize::from(b % 5)]),
        ),
        (
            b"Colors".to_vec(),
            PdfObject::Int([1, 3, 4, 0, 33][usize::from(b / 5 % 5)]),
        ),
        (
            b"BitsPerComponent".to_vec(),
            PdfObject::Int([8, 1, 16, 2, 0][usize::from(b / 25 % 5)]),
        ),
        (
            b"Columns".to_vec(),
            PdfObject::Int([1, 7, 1 << 20, 0, -1][usize::from(a % 5)]),
        ),
    ]));
    let _ = apply_filter_chain(body, Some(&filter), Some(&parms));
    let _ = decode_like_pdfium_checked(body, Some(&filter), Some(&parms), &|_| None);
}

fn lookup<'a>(values: &'a Json, key: &str) -> Option<ParamValue<'a>> {
    let mut node = values;
    for part in key.split('.') {
        node = node.get(part)?;
    }
    Some(match node {
        Json::String(text) => ParamValue::Str(text),
        Json::Number(number) => ParamValue::Number(number.as_f64()?),
        Json::Bool(flag) => ParamValue::Bool(*flag),
        _ => return None,
    })
}

/// Zint 编出来的条码：大小是有限的正数，条都在符号里面。编不出来时有说明。
fn check_drawing(result: Result<Drawing, barcode::BarcodeError>) {
    match result {
        Ok(drawing) => {
            assert!(drawing.width.is_finite() && drawing.width > 0.0);
            assert!(drawing.height.is_finite() && drawing.height > 0.0);
            for bar in &drawing.bars {
                assert!(bar.width > 0.0 && bar.height > 0.0, "{bar:?}");
                assert!(
                    bar.x >= -0.01 && bar.x + bar.width <= drawing.width + 0.01,
                    "{bar:?}"
                );
                assert!(
                    bar.y >= -0.01 && bar.y + bar.height <= drawing.height + 0.01,
                    "{bar:?}"
                );
            }
        }
        Err(error) => assert!(!error.0.is_empty()),
    }
}

/// 组件参数：任意 JSON 当成每种组件的参数检查，内容拿去编 QR 码和 Zint 的几种条码，都不能 panic；
/// 检查通过时报的键一定是这种组件的参数，条码编得出来或者有说明。
pub fn component_params(data: &[u8]) {
    let Ok(values) = serde_json::from_slice::<Json>(data) else {
        if let Ok(text) = std::str::from_utf8(data) {
            for level in ["L", "M", "Q", "H"] {
                if let Some(level) = qr::correction_level(level) {
                    let _ = qr::encode(text, level);
                }
            }
            for symbology in Symbology::ALL {
                check_drawing(barcode::draw(symbology, &Settings::new(text, 1.0, 10.0)));
            }
            let gs1 = Settings {
                gs1: true,
                square: false,
                ..Settings::new(text, 1.0, 0.0)
            };
            check_drawing(barcode::draw(Symbology::DataMatrix, &gs1));
        }
        return;
    };
    let mut given: Vec<String> = params::WIRE_KEYS
        .iter()
        .filter(|key| **key != "extra" && values.get(key).is_some())
        .map(|key| (*key).to_owned())
        .collect();
    if let Some(Json::Object(extra)) = values.get("extra") {
        given.extend(extra.keys().map(|key| format!("extra.{key}")));
    }
    let given: Vec<&str> = given.iter().map(String::as_str).collect();
    for def in params::COMPONENTS {
        match params::check(def, &given, |key| lookup(&values, key)) {
            Err(problem) => {
                assert!(!problem.message.is_empty());
                assert!(
                    def.param(problem.key).is_some() || params::WIRE_KEYS.contains(&problem.key),
                    "报了不存在的键 {}",
                    problem.key
                );
            }
            // 通过检查的参数，提示也要算得出来，报的键是这种组件的参数；大写数量与金额一定写得出来
            Ok(()) => {
                for advice in params::advice(def, |key| lookup(&values, key)) {
                    assert!(def.param(advice.key).is_some() && !advice.message.is_empty());
                }
                if def.kind == params::AMOUNT_WORDS.kind {
                    let content = match lookup(&values, "content") {
                        Some(ParamValue::Str(text)) => text,
                        _ => def.text_default("content").unwrap_or_default(),
                    };
                    let words = amount_words::compose(content, |key| lookup(&values, key));
                    assert!(
                        words.is_some_and(|words| !words.is_empty()),
                        "{content:?} 写不出来"
                    );
                }
                if let Some(symbology) = Symbology::from_kind(def.kind) {
                    let content = match lookup(&values, "content") {
                        Some(ParamValue::Str(text)) => text,
                        _ => def.text_default("content").unwrap_or_default(),
                    };
                    let filled = template::fill(content, &Vars::default()).unwrap_or_default();
                    check_drawing(barcode::draw_component(symbology, &filled, |key| {
                        lookup(&values, key)
                    }));
                }
                // 通过检查的模板一定填得出来（批量生成时的序号最大 99,999,999 + 9999 × 9999，补零到 8 位）
                for param in def.params.iter().filter(|param| param.template) {
                    if let Some(ParamValue::Str(text)) = lookup(&values, param.key) {
                        for vars in [Vars::default(), Vars::new(199_970_000, 8, 10_000)] {
                            assert!(template::fill(text, &vars).is_ok(), "{text:?} 填不出来");
                        }
                    }
                }
            }
        }
    }
    if let Some(Json::String(content)) = values.get("content") {
        if let Some(level) = qr::correction_level("M") {
            let _ = qr::encode(content, level);
        }
        // 批量生成写进结果的内容是填好再转义的：转义之后再填一次要原样回来
        let escaped = template::escape(content);
        assert_eq!(
            template::fill(&escaped, &Vars::default()).as_deref(),
            Ok(content.as_str())
        );
        let _ = template::uses(content);
    }
}

/// 协议消息：任意字节当成一帧的正文，判定消息种类，请求的参数按各个方法的参数类型解析。
pub fn ipc_message(data: &[u8]) {
    let Ok(value) = serde_json::from_slice::<Json>(data) else {
        return;
    };
    let params = value.get("params").cloned().unwrap_or(Json::Null);
    let _ = Incoming::from_value(value);
    macro_rules! try_params {
        ($($ty:ty),* $(,)?) => {
            $( let _ = serde_json::from_value::<$ty>(params.clone()); )*
        };
    }
    try_params!(
        m::HelloParams,
        m::ConfigureParams,
        m::DocOpenParams,
        m::DocCreateBlankParams,
        m::DocSaveParams,
        m::DocSnapshotParams,
        m::OcrPageParams,
        m::OcrApplyLayersParams,
        m::CompPlaceParams,
        m::CompPlaceImageParams,
        m::CompUpdateParams,
        m::CompSetFieldParams,
        m::CompSetTabOrderParams,
        m::ObjListParams,
        m::ObjHitTestParams,
        m::EditSetTextParams,
        m::TextLineParams,
        m::TextNamesParams,
        m::EditTransformParams,
        m::EditSetStyleParams,
        m::EditZOrderParams,
        m::EditDeleteParams,
        m::PageInsertParams,
        m::PageDeleteParams,
        m::PageExtractParams,
        m::PageMoveParams,
        m::PageRotateParams,
        m::PageSetCropBoxParams,
        m::HistoryJumpParams,
        m::RenderTilesParams,
        m::TileFetchParams,
        m::BatchTableCheckParams,
        m::BatchTablePrepareParams,
        m::BatchTableData,
    );
}

/// 读表格（方案 11.7）：按内容认格式。任何输入都不能 panic（第三方解析器的 panic 由 `read` 接住），读出来的
/// 守得住说好的上限，照它认出来的工作表、表头行再读一次还是同一份（引擎按这个复用读过的表格）；照列名找表头的
/// `read_for` 也一样（这里随便拿名字长度是奇数的当要用的列名）。输入另外当作 xlsx 里工作表的内容装进去读一遍：
/// 直接改 zip 里的字节大多过不了校验，到不了解析 XML 的地方。
pub fn table_read(data: &[u8]) {
    read_table(data);
    read_table(&seeds::xlsx_with_sheet(data));
}

fn read_table(bytes: &[u8]) {
    let odd = |name: &str| name.chars().count() % 2 == 1;
    for table in [
        magpdf_table::read(bytes, None, None),
        magpdf_table::read_for(bytes, None, &odd),
    ]
    .into_iter()
    .flatten()
    {
        check_table(bytes, table);
    }
}

fn check_table(bytes: &[u8], table: magpdf_table::Table) {
    assert!(table.columns.len() <= magpdf_table::COLUMNS_MAX, "列太多");
    assert!(table.rows.len() <= magpdf_table::ROWS_MAX, "行太多");
    let mut last = table.header_row;
    for row in &table.rows {
        assert!(row.number > last, "行号不是越来越大：{}", row.number);
        last = row.number;
        assert_eq!(row.cells.len(), table.columns.len(), "格子数对不上");
        assert!(
            row.cells
                .iter()
                .all(|cell| cell.chars().count() <= magpdf_table::CELL_MAX_CHARS),
            "格子里的字太多"
        );
        assert!(
            row.flags
                .iter()
                .all(|(column, _)| *column < row.cells.len()),
            "说明指着没有的列"
        );
    }
    let again = magpdf_table::read(bytes, Some(&table.sheet), Some(table.header_row));
    assert_eq!(
        again.as_ref(),
        Ok(&table),
        "指定读出来的工作表、表头行，读的不一样了"
    );
}
