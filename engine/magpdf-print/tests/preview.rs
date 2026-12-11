#![cfg(feature = "pdfium")]
//! 预览位图和“内容打不出来”的判断（`render_preview`、`content_outside_printable`）。
//! 用 PDFium 渲染，所以要开 `pdfium` 特性；不碰打印机。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Mutex;

use magpdf_ipc::messages::{PrintAnnotations, PrintColor, PrintScale};
use magpdf_print::layout::{Layout, LayoutInput, layout};
use magpdf_print::render::{
    PreviewPlan, RenderStyle, content_outside_printable, preview_size, render_preview,
};
use pdfium_sys::{Bitmap, Document, Library};

/// 同一个进程只能有一个 PDFium `Library`。
static SERIAL: Mutex<()> = Mutex::new(());

const A4: [f32; 2] = [595.28, 841.89];
/// 有 5 mm 不可打印边的 A4：左、上、右、下。
const A4_PRINTABLE: [f32; 4] = [14.17, 14.17, 581.11, 827.72];

fn pdf(media_box: &str, content: &str) -> Vec<u8> {
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {media_box} /Contents 4 0 R /Resources << >> >>"
        ),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    out
}

fn style(color: PrintColor, label: bool) -> RenderStyle {
    RenderStyle::new(color, PrintAnnotations::DocAndAnnots, label)
}

fn layout_of(page: [f32; 2], scale: PrintScale, printable: [f32; 4]) -> Layout {
    layout(&LayoutInput {
        page,
        paper: A4,
        printable,
        scale,
        offset_mm: [0.0, 0.0],
    })
    .expect("排版")
}

/// 预览里 `(x, y)`（按纸张 pt 算）这个点的 RGB。
fn rgb_at(bitmap: &Bitmap, width_px: u32, x_pt: f32, y_pt: f32) -> [u8; 3] {
    let scale = width_px as f32 / A4[0];
    let x = ((x_pt * scale) as u32).min(bitmap.width() - 1);
    let y = ((y_pt * scale) as u32).min(bitmap.height() - 1);
    let [b, g, r, _] = bitmap.pixel(x, y);
    [r, g, b]
}

fn close(actual: [u8; 3], expected: [u8; 3]) -> bool {
    actual
        .iter()
        .zip(expected)
        .all(|(a, e)| a.abs_diff(e) <= 12)
}

#[track_caller]
fn assert_rgb(bitmap: &Bitmap, width_px: u32, at: (f32, f32), expected: [u8; 3]) {
    let actual = rgb_at(bitmap, width_px, at.0, at.1);
    assert!(
        close(actual, expected),
        "{at:?} 应该是 {expected:?}，实际是 {actual:?}"
    );
}

const WHITE: [u8; 3] = [255, 255, 255];
const RED: [u8; 3] = [255, 0, 0];
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];

fn preview(
    doc: &Document<'_>,
    layout: Layout,
    style: RenderStyle,
    dpi: [u32; 2],
    width: u32,
) -> Bitmap {
    let page = doc.page(0).expect("取页");
    render_preview(
        &page,
        &PreviewPlan {
            paper_pt: A4,
            layout,
            dpi,
            style,
            width,
        },
    )
    .expect("预览")
}

#[test]
fn page_lands_where_the_layout_puts_it() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 595.28 841.89]", "1 0 0 rg 100 700 100 50 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of(A4, PrintScale::Actual, A4_PRINTABLE);
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Color, false),
        [600, 600],
        595,
    );
    assert_eq!((bitmap.width(), bitmap.height()), preview_size(A4, 595));
    assert_rgb(&bitmap, 595, (150.0, 117.0), RED);
    assert_rgb(&bitmap, 595, (50.0, 117.0), WHITE);
    assert_rgb(&bitmap, 595, (150.0, 200.0), WHITE);
}

#[test]
fn smaller_page_is_centered_and_the_rest_of_the_paper_is_white() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // A5 的页（419.53 × 595.28）：整个涂成绿色，打到 A4 纸上实际大小，居中
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 419.53 595.28]", "0 1 0 rg 0 0 419.53 595.28 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of([419.53, 595.28], PrintScale::Actual, A4_PRINTABLE);
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Color, false),
        [600, 600],
        595,
    );
    // 页面在 (87.9..507.4, 123.3..718.6)
    assert_rgb(&bitmap, 595, (300.0, 400.0), GREEN);
    assert_rgb(&bitmap, 595, (60.0, 400.0), WHITE);
    assert_rgb(&bitmap, 595, (300.0, 100.0), WHITE);
    assert_rgb(&bitmap, 595, (540.0, 400.0), WHITE);
}

#[test]
fn landscape_page_is_rotated_counterclockwise_onto_portrait_paper() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 横向页，蓝块在 (100..200, 145..195)；逆时针转 90° 之后在 (145..195, 642..742)
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 841.89 595.28]", "0 0 1 rg 100 400 100 50 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of([841.89, 595.28], PrintScale::Actual, A4_PRINTABLE);
    assert!(placed.rotated);
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Color, false),
        [600, 600],
        595,
    );
    assert_rgb(&bitmap, 595, (170.0, 692.0), BLUE);
    assert_rgb(&bitmap, 595, (170.0, 600.0), WHITE);
    // 顺时针转的话蓝块会在 (400..450, 100..200)
    assert_rgb(&bitmap, 595, (425.0, 150.0), WHITE);
}

#[test]
fn gray_preview_has_equal_channels() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 595.28 841.89]", "1 0 0 rg 100 700 100 50 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of(A4, PrintScale::Actual, A4_PRINTABLE);
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Gray, false),
        [600, 600],
        595,
    );
    let [r, g, b] = rgb_at(&bitmap, 595, 150.0, 117.0);
    assert!(r == g && g == b, "灰度预览三个通道应该相等：{r} {g} {b}");
    assert!(r < 150, "红色换成灰度是中灰：{r}");
    assert_rgb(&bitmap, 595, (50.0, 117.0), WHITE);
}

#[test]
fn part_of_the_page_beyond_the_paper_is_cut_off() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 绿块在页面中央 (250..350, 391.9..441.9)；放大到 200% 之后在纸上 (202..402, 363..463)
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 595.28 841.89]", "0 1 0 rg 250 400 100 50 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of(A4, PrintScale::Custom { percent: 200.0 }, A4_PRINTABLE);
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Color, false),
        [600, 600],
        595,
    );
    assert_eq!((bitmap.width(), bitmap.height()), preview_size(A4, 595));
    assert_rgb(&bitmap, 595, (300.0, 410.0), GREEN);
    assert_rgb(&bitmap, 595, (100.0, 410.0), WHITE);
}

#[test]
fn label_preview_is_drawn_on_the_printer_dot_grid() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(
        &lib,
        pdf("[0 0 595.28 841.89]", "1 0 0 rg 100 700 100 50 re f"),
        None,
    )
    .expect("打开");
    let placed = layout_of(A4, PrintScale::Actual, A4_PRINTABLE);
    // 203 dpi 的点阵（A4 约 1678 × 2373 点），再缩放到预览的 400 像素宽
    let bitmap = preview(
        &doc,
        placed,
        style(PrintColor::Color, true),
        [203, 203],
        400,
    );
    assert_eq!((bitmap.width(), bitmap.height()), preview_size(A4, 400));
    assert_rgb(&bitmap, 400, (150.0, 117.0), RED);
    assert_rgb(&bitmap, 400, (50.0, 117.0), WHITE);
}

/// 页面 `page`、内容 `content` 打到 A4 纸上，`scale` 缩放，有没有内容打不出来。
fn clipped(page: [f32; 2], content: &str, scale: PrintScale) -> bool {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let media_box = format!("[0 0 {} {}]", page[0], page[1]);
    let doc = Document::load_bytes(&lib, pdf(&media_box, content), None).expect("打开");
    let page_ref = doc.page(0).expect("取页");
    let placed = layout_of(page, scale, A4_PRINTABLE);
    content_outside_printable(
        &page_ref,
        &placed,
        A4_PRINTABLE,
        style(PrintColor::Color, false),
    )
    .expect("检查")
}

#[test]
fn wide_white_margins_are_not_clipped_by_the_unprintable_border() {
    // A4 的页打到有 5 mm 不可打印边的 A4 纸上：页面的矩形伸出可打印区域，但伸出去的页边是空白
    assert!(!clipped(
        A4,
        "1 0 0 rg 100 700 100 50 re f",
        PrintScale::Actual
    ));
}

#[test]
fn content_reaching_the_page_edge_is_clipped() {
    // 整条贴着页面底边的色带，落在不可打印的 5 mm 里
    assert!(clipped(
        A4,
        "0 0 0 rg 0 0 595.28 30 re f",
        PrintScale::Actual
    ));
    // 贴着左边
    assert!(clipped(
        A4,
        "0 0 0 rg 0 300 30 100 re f",
        PrintScale::Actual
    ));
}

#[test]
fn content_just_inside_the_printable_area_is_not_clipped() {
    // 内容离页边 20 pt，比 5 mm（14.2 pt）多
    assert!(!clipped(
        A4,
        "0 0 0 rg 20 20 555 800 re f",
        PrintScale::Actual
    ));
}

#[test]
fn page_that_fits_inside_the_printable_area_is_never_clipped() {
    // A6 的页打到 A4 纸上居中，整页都在可打印区域里，全页涂黑也不算
    assert!(!clipped(
        [297.64, 419.53],
        "0 0 0 rg 0 0 297.64 419.53 re f",
        PrintScale::Actual
    ));
}

#[test]
fn content_beyond_the_paper_counts_but_blank_overhang_does_not() {
    // 放大到 150%：页面比纸张每边大出约 150 pt，伸出去的部分在预览图里没有画，也要检查
    assert!(!clipped(
        A4,
        "0 0 0 rg 250 400 100 50 re f",
        PrintScale::Custom { percent: 150.0 }
    ));
    // 左下角有内容：放大后在纸张之外
    assert!(clipped(
        A4,
        "0 0 0 rg 10 10 50 50 re f",
        PrintScale::Custom { percent: 150.0 }
    ));
}

#[test]
fn faint_antialiasing_near_the_border_is_not_content() {
    // 内容的边正好在可打印区域的边界上：边上抗锯齿的那点灰不算
    assert!(!clipped(
        A4,
        "0 0 0 rg 14.17 14.17 566.94 813.55 re f",
        PrintScale::Actual
    ));
}
