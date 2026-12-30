//! 拼版（方案 11.7 的“拼版到 A4 标签纸”）：把一份文档的页按行列排到大纸上，生成一份新文档，是按网格拆分反过来。
//! 版面、摆位、问题的说法在 [`magpdf_print::sheet`]（纯计算，界面照同样的规矩算一遍画示意图）。
//!
//! - 原内容不重新生成（方案 11.7）：每一页做成一个 Form XObject，一张纸的内容只是每个摆放一行“矩阵 + `Do`”；一页
//!   放几份时各份引用同一个 Form。页面框外面的内容由 Form 的 `/BBox` 裁掉，不会露到旁边的格子里。
//! - Form 用 PDFium 的拼页（[`Document::n_up`]）一次做出来：全部页拼到一张纸上，只要里面的那些 Form。拼一次用同
//!   一个导出器、同一张对象对照表，各页共用的字体、图片、固定内容只复制一份。每页调一次
//!   `FPDF_NewXObjectFromPage` 的话，每次都把共用的东西再复制一遍（1000 张标签就是 1000 份字体）。
//! - 大纸页自己写（页字典、内容流、资源），不用 PDFium 生成：PDFium 生成内容流的时间和文档里已有的页数成正比。
//!   写完只留引用得到的对象再写一遍，拼页那一张和别的没人用的对象就丢掉了。
//! - 批注和表单域（选了“带上”时）先在读进来的这份快照上画进页面，和打印一个做法（[`crate::print_forms`]）。
//! - 原文档的图层默认开着还是关着、只在屏幕上显示还是只打印，照样带进结果（[`layer_carry`]）；套打底图、设为
//!   不打印的内容照样不打印：图层要登记进文档目录（和按网格拆分的最后两步一样）。
//! - 拼版在任务进程里跑（方案 3.3），读的是编辑进程写出来的这几页（`page.extract`），结果是一份新文档。那份快照是
//!   一页一页导出的，几页共用的字体、图片、固定内容每页各带一份，拼之前并成一份（[`merge_resources`]）。
//!
//! 和别的拼页一样，页面字典上的 `/Group`（页面级透明组）、`/UserUnit` 不带过去（PDFium 本来也不认 `/UserUnit`）。

use std::collections::BTreeSet;
use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::content::parser::{Element, StreamParser, name_decode};
use magpdf_content::pdf::layer_carry::{self, LayerCarryError};
use magpdf_content::pdf::noprint::NoPrintError;
use magpdf_content::pdf::overlay::{OverlayLayerError, register};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::writer::IncrementalWriter;
use magpdf_content::pdf::{PdfDict, PdfObject, PdfStreamRef, encode_flate, format_real};
use magpdf_content::rewrite::{merge_resources, save_reachable};
use magpdf_ipc::messages::{ImposeLayout, ImposeOrder, ImposeScale};
use magpdf_print::sheet::{
    self, BORDER_GRAY, BORDER_WIDTH_PT, Grid, Margins, Order, Placed, Repeat, Scale, Sequence,
    SheetError,
};
use pdfium_sys::{Document, Library, SaveFlags};

use crate::print_forms;

/// 怎么拼：版面、每页怎么放、排多少。长度是 pt。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Layout {
    pub grid: Grid,
    pub scale: Scale,
    /// 页面和格子一横一竖时转 90°。
    pub rotate: bool,
    pub repeat: Repeat,
    pub order: Order,
    /// 给有内容的格子画边框。
    pub borders: bool,
    /// 批注和表单域照打印的样子画进页面；不选时结果里没有它们。
    pub annotations: bool,
}

/// 协议里的版面（界面 → 主进程 → 任务进程原样传的那一份）换成这里的。
impl From<&ImposeLayout> for Layout {
    fn from(layout: &ImposeLayout) -> Self {
        let margins = layout.margins;
        Self {
            grid: Grid {
                sheet: layout.sheet,
                cols: layout.cols,
                rows: layout.rows,
                margins: Margins {
                    top: margins.top,
                    right: margins.right,
                    bottom: margins.bottom,
                    left: margins.left,
                },
                gaps: layout.gaps,
            },
            scale: match layout.scale {
                ImposeScale::Actual => Scale::Actual,
                ImposeScale::Fit => Scale::Fit,
            },
            rotate: layout.rotate,
            repeat: Repeat {
                copies: layout.copies,
                fill: layout.fill,
                start: layout.start,
            },
            order: match layout.order {
                ImposeOrder::Across => Order::Across,
                ImposeOrder::Down => Order::Down,
            },
            borders: layout.borders,
            annotations: layout.annotations,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ImposeError {
    /// 版面、页面上的问题，话直接给用户看。
    #[error(transparent)]
    Sheet(#[from] SheetError),
    /// `page` 从 1 数。
    #[error(
        "第 {page} 页的批注和表单域没能画进页面；去掉“带上批注和表单域里填的内容”的勾可以接着拼"
    )]
    Flatten { page: usize },
    #[error(transparent)]
    Pdfium(#[from] pdfium_sys::Error),
    /// 拼版页写不出来，说明是给开发看的。
    #[error("拼版页写不出来：{0}")]
    Compose(String),
    /// 原文档的图层设置没能带进结果（[`layer_carry`]）。
    #[error("原文件的图层设置带不进结果：{0}")]
    Carry(#[from] LayerCarryError),
    /// 套打底图的图层没能登记进结果（[`register`]），说明是给开发看的。
    #[error("套打图层写不进文件：{0}")]
    Layers(#[from] OverlayLayerError),
    /// 设为不打印的内容没能包进结果的图层（[`magpdf_content::pdf::noprint`]），说明是给开发看的。
    #[error("不打印的设置写不进文件：{0}")]
    NoPrint(#[from] NoPrintError),
    #[error("已取消")]
    Cancelled,
}

/// 拼出来的新文档。
#[derive(Debug)]
pub struct Imposed {
    pub bytes: Vec<u8>,
    /// 几张纸。
    pub pages: usize,
}

/// 把 `source`（一份 PDF）的页照 `layout` 拼成一份新文档。版面和页面先照 [`sheet::check`] 查一遍。开始时调一次
/// `progress(0, 共几张)`，之后每排好一张纸调一次 `progress(排好几张, 共几张)`，它返回 `false` 时停下（取消）。
pub fn impose(
    lib: &Library,
    source: Vec<u8>,
    layout: &Layout,
    mut progress: impl FnMut(usize, usize) -> bool,
) -> Result<Imposed, ImposeError> {
    let mut document = crate::prepare::load(lib, Arc::new(source), None)?;
    // 打开前改两处。一、拼页只复制页面引用得到的对象，原文档图层默认开关这些设置要另外带过去：给每个组记上号。
    // 二、快照是一页一页导出的（page.extract），几页共用的字体、图片、固定内容每页各带了一份：并成一份，结果里
    // 只存一份。先记号后合并：名字一样的两个图层记了不同的号，引用它们的内容不会并到一起。
    let mut marked = None;
    if let Some(bytes) = document.shared_bytes() {
        marked = layer_carry::mark(&bytes)?;
        let merged = merge_resources(marked.as_ref().unwrap_or(&bytes), 0).map(Arc::new);
        if let Some(next) = merged.or_else(|| marked.clone()) {
            document = Document::load_shared(lib, next, None)?;
        }
    }
    let sizes = (0..document.page_count())
        .map(|index| {
            document
                .page_size(index)
                .map(|(width, height)| [width, height])
        })
        .collect::<pdfium_sys::Result<Vec<_>>>()?;
    let sequence = sheet::check(
        &layout.grid,
        layout.scale,
        layout.rotate,
        layout.repeat,
        &sizes,
    )?;
    let sheets = sequence.sheets();
    let mut report = |done: usize| -> Result<(), ImposeError> {
        if progress(done, sheets) {
            Ok(())
        } else {
            Err(ImposeError::Cancelled)
        }
    };
    report(0)?;
    if layout.annotations {
        draw_annotations(&document)?;
    }
    let forms = forms_sheet(&document, sizes.len())?;
    drop(document);
    let mut bytes = compose(forms, layout, &sizes, &sequence, &mut report)?;
    if let Some(marked) = &marked {
        bytes = layer_carry::restore(bytes, marked)?;
    }
    // 拼页和自己写的页都不带文档目录里的图层登记，套打底图、不打印的内容要补上
    let bytes = register(&bytes)?.unwrap_or(bytes);
    let bytes = crate::save::hide_in_new(bytes, sheets, false)?;
    Ok(Imposed {
        bytes,
        pages: sheets,
    })
}

/// 批注和表单域画进页面。只动有批注的页。
fn draw_annotations(document: &Document<'_>) -> Result<(), ImposeError> {
    let mut pages = Vec::new();
    for index in 0..document.page_count() {
        let failed = || ImposeError::Flatten { page: index + 1 };
        let page = document.load_page(index).map_err(|_| failed())?;
        if page.annotations().is_empty() {
            continue;
        }
        // PDFium 压平时照页面字典上直接写着的 MediaBox、CropBox 改页面框：继承来的 MediaBox、超出 MediaBox 的
        // CropBox 会让页面变大变小。先把看得见的那一块写实在页面上，压平前后显示的尺寸一样
        let shown = page.bounding_box().ok_or_else(failed)?;
        page.set_media_box(shown);
        page.set_crop_box(shown);
        pages.push(index);
    }
    print_forms::flatten_pages(document, &pages, false)
        .map_err(|(index, _)| ImposeError::Flatten { page: index + 1 })
}

/// 拼页那一张上每格的边长（pt）。版面用不上，只要里面的 Form。
const FORM_CELL: f32 = 100.0;

/// 每一页做成一个 Form XObject：全部页拼到一张纸上（一个导出器，各页共用的资源只复制一份），返回这份中间文档。
fn forms_sheet(document: &Document<'_>, pages: usize) -> Result<Vec<u8>, ImposeError> {
    // 一张只放一页时 PDFium 原样复制页面、不做 Form，所以至少两格
    let columns = pages.max(2);
    let sheet = document.n_up(columns as f32 * FORM_CELL, FORM_CELL, columns, 1)?;
    Ok(sheet.save_to_vec(SaveFlags::NO_INCREMENTAL)?)
}

/// `forms` 是 [`forms_sheet`] 那一份。在它后面追加新的页树（每张纸一页，内容只引用拼页做好的 Form），文档目录指向
/// 新页树，再只留引用得到的对象写一遍。每排好一张纸调一次 `report`。
fn compose(
    forms: Vec<u8>,
    layout: &Layout,
    sizes: &[[f32; 2]],
    sequence: &Sequence,
    report: &mut impl FnMut(usize) -> Result<(), ImposeError>,
) -> Result<Vec<u8>, ImposeError> {
    let broken = |what: &str| ImposeError::Compose(what.to_owned());
    let document = PdfDocument::load(forms).map_err(|error| broken(&error.to_string()))?;
    let forms = drawn_forms(&document)
        .filter(|forms| forms.len() == sizes.len())
        .ok_or_else(|| broken("拼页里的 Form 和页对不上"))?;
    let (root, mut catalog) = document
        .trailer_dict()
        .get(b"Root")
        .and_then(PdfObject::as_ref)
        .and_then(|(number, _)| Some((number, document.object(number)?.as_dict()?.clone())))
        .ok_or_else(|| broken("拼页那一份没有文档目录"))?;

    let mut writer = IncrementalWriter::new(&document);
    // 页树根的号先占下，页字典要指着它
    let tree = writer.next_number();
    writer.insert(tree, 0, PdfObject::Null);
    let [width, height] = layout.grid.sheet;
    let mut kids = Vec::with_capacity(sequence.sheets());
    for sheet in 0..sequence.sheets() {
        let mut content = Vec::new();
        let mut used = BTreeSet::new();
        let mut cells = Vec::new();
        for slot in sequence.on_sheet(sheet) {
            let cell = layout.grid.cell(slot.cell, layout.order);
            let placed = sheet::place(sizes[slot.page], cell, layout.scale, layout.rotate)
                .ok_or_else(|| broken("页面放不进格子"))?;
            draw_form(&mut content, &placed, height, slot.page);
            used.insert(slot.page);
            cells.push(cell);
        }
        if layout.borders {
            draw_borders(&mut content, &cells, height);
        }
        let contents = writer.add(flate_stream(&content));
        let xobjects = used
            .iter()
            .map(|&page| (form_name(page), forms[page].clone()));
        let page = writer.add(dictionary([
            (b"Type", PdfObject::Name(b"Page".to_vec())),
            (b"Parent", PdfObject::Ref(tree, 0)),
            (
                b"MediaBox",
                PdfObject::Array([0.0, 0.0, width, height].map(real).to_vec()),
            ),
            (
                b"Resources",
                dictionary([(b"XObject", PdfObject::Dict(PdfDict::from_entries(xobjects)))]),
            ),
            (b"Contents", PdfObject::Ref(contents, 0)),
        ]));
        kids.push(PdfObject::Ref(page, 0));
        report(sheet + 1)?;
    }
    let count = PdfObject::Int(i64::try_from(kids.len()).unwrap_or(i64::MAX));
    writer.insert(
        tree,
        0,
        dictionary([
            (b"Type", PdfObject::Name(b"Pages".to_vec())),
            (b"Kids", PdfObject::Array(kids)),
            (b"Count", count),
        ]),
    );
    catalog.set(b"Pages", PdfObject::Ref(tree, 0));
    writer
        .replace(root, PdfObject::Dict(catalog))
        .map_err(|error| broken(&error.to_string()))?;
    let bytes = writer
        .finish()
        .map_err(|error| broken(&error.to_string()))?;
    let written = PdfDocument::load(bytes).map_err(|error| broken(&error.to_string()))?;
    Ok(save_reachable(&written).bytes)
}

/// 拼页那一张上按画的先后（就是原页的先后）引用的 Form。
fn drawn_forms(document: &PdfDocument) -> Option<Vec<PdfObject>> {
    let page = walk_pages(document).into_iter().next().flatten()?;
    let xobjects = document.resolve(page.resources.as_ref()?.get(b"XObject"))?;
    let xobjects = xobjects.as_dict()?;
    let content = Content::read(document, &page.contents).data;
    let mut parser = StreamParser::new(&content);
    let mut operand = None;
    let mut forms = Vec::new();
    loop {
        match parser.next_element() {
            Element::EndOfData => return Some(forms),
            Element::Name => operand = Some(name_decode(&parser.word()[1..])),
            Element::Keyword if parser.word() == b"Do" => {
                let form = xobjects.get(&operand.take()?)?;
                form.as_ref()?;
                forms.push(form.clone());
            }
            _ => {}
        }
    }
}

/// 第 `page` 页的 Form 在大纸页资源里的名字。
fn form_name(page: usize) -> Vec<u8> {
    format!("P{page}").into_bytes()
}

/// 画一个摆放。Form 画出来是页面显示出来的样子，左下角在原点（y 向上），宽高是页面显示的尺寸。
fn draw_form(content: &mut Vec<u8>, placed: &Placed, sheet_height: f32, page: usize) {
    let [left, _, right, bottom] = placed.rect;
    let bottom = sheet_height - bottom;
    let scale = placed.scale;
    // 逆时针转 90° 是 (x, y) → (−y, x)，页面的左下角落到矩形的右下角
    let matrix = if placed.rotated {
        [0.0, scale, -scale, 0.0, right, bottom]
    } else {
        [scale, 0.0, 0.0, scale, left, bottom]
    };
    content.extend_from_slice(b"q ");
    push_numbers(content, &matrix);
    content.extend_from_slice(b"cm /");
    content.extend_from_slice(&form_name(page));
    content.extend_from_slice(b" Do Q\n");
}

/// 有内容的格子的边框，画在内容上面。画成一条路径，相邻格子共用的边不会叠深。
fn draw_borders(content: &mut Vec<u8>, cells: &[[f32; 4]], sheet_height: f32) {
    content.extend_from_slice(b"q ");
    push_numbers(content, &[BORDER_GRAY]);
    content.extend_from_slice(b"G ");
    push_numbers(content, &[BORDER_WIDTH_PT]);
    content.extend_from_slice(b"w\n");
    for &[left, top, right, bottom] in cells {
        push_numbers(
            content,
            &[left, sheet_height - bottom, right - left, bottom - top],
        );
        content.extend_from_slice(b"re\n");
    }
    content.extend_from_slice(b"S Q\n");
}

/// 内容流里的几个数，每个后面带一个空格。
fn push_numbers(content: &mut Vec<u8>, values: &[f32]) {
    for &value in values {
        content.extend_from_slice(format_real(f64::from(value)).as_bytes());
        content.push(b' ');
    }
}

fn real(value: f32) -> PdfObject {
    PdfObject::Real(f64::from(value))
}

fn dictionary<const N: usize>(entries: [(&[u8], PdfObject); N]) -> PdfObject {
    PdfObject::Dict(PdfDict::from_entries(
        entries.map(|(key, value)| (key.to_vec(), value)),
    ))
}

/// 压缩过的内容流。
fn flate_stream(content: &[u8]) -> PdfObject {
    let data = encode_flate(content);
    let length = PdfObject::Int(i64::try_from(data.len()).unwrap_or(i64::MAX));
    PdfObject::Stream(PdfStreamRef {
        dict: PdfDict::from_entries([
            (b"Length".to_vec(), length),
            (b"Filter".to_vec(), PdfObject::Name(b"FlateDecode".to_vec())),
        ]),
        data,
        span: (0, 0),
    })
}

#[cfg(test)]
mod tests;
