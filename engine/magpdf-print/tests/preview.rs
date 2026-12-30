#![cfg(feature = "pdfium")]
//! 预览位图和“内容打不出来”的判断（`render_preview`、每张纸打印多页时的 `blank_preview`、`draw_on_preview`、
//! `frame_preview`，还有 `content_outside_printable`）。用 PDFium 渲染，所以要开 `pdfium` 特性；不碰打印机。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Mutex;

use magpdf_ipc::messages::{PerSheet, PerSheetOrder, PrintAnnotations, PrintColor, PrintScale};
use magpdf_print::layout::{Layout, LayoutInput, layout};
use magpdf_print::nup::{nup_place, nup_sheet};
use magpdf_print::render::{
    PreviewPlan, RenderStyle, blank_preview, content_outside_printable, draw_on_preview,
    frame_preview, preview_size, render_preview,
};
use pdfium_sys::{Bitmap, Document, Library};

/// 同一个进程只能有一个 PDFium `Library`。
static SERIAL: Mutex<()> = Mutex::new(());

const A4: [f32; 2] = [595.28, 841.89];
/// 有 5 mm 不可打印边的 A4：左、上、右、下。
const A4_PRINTABLE: [f32; 4] = [14.17, 14.17, 581.11, 827.72];

fn pdf(media_box: &str, content: &str) -> Vec<u8> {
    pdf_pages(&[(media_box, content)])
}

/// 多页 PDF：每页给出 `/MediaBox` 的数组和内容流。
fn pdf_pages(pages: &[(&str, &str)]) -> Vec<u8> {
    let kids: Vec<String> = (0..pages.len())
        .map(|i| format!("{} 0 R", 3 + 2 * i))
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            pages.len()
        ),
    ];
    for (i, (media_box, content)) in pages.iter().enumerate() {
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {media_box} /Contents {} 0 R /Resources << >> >>",
            4 + 2 * i
        ));
        objects.push(format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ));
    }
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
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

// ---- 每张纸打印多页 ----

/// 每张纸打印多页时的整张预览：`doc` 的页依次放进格子，和引擎进程画的一样。返回预览图、纸是不是横着读、各页的
/// 排版。
fn sheet_preview(
    doc: &Document<'_>,
    per_sheet: PerSheet,
    printable: [f32; 4],
    width: u32,
) -> (Bitmap, bool, Vec<Layout>) {
    let first = doc.page(0).expect("第一页");
    let sheet = nup_sheet(A4, printable, per_sheet, [first.width(), first.height()]).expect("分格");
    let mut bitmap = blank_preview(A4, width);
    let layouts: Vec<Layout> = (0..doc.page_count())
        .map(|index| {
            let page = doc.page(index).expect("取页");
            let slot = u32::try_from(index).expect("页数");
            let placed = nup_place(
                &sheet,
                slot,
                [page.width(), page.height()],
                printable,
                [0.0, 0.0],
            )
            .expect("排版");
            draw_on_preview(
                &page,
                &mut bitmap,
                A4,
                &placed,
                style(PrintColor::Color, false),
            )
            .expect("画上");
            placed
        })
        .collect();
    if per_sheet.borders {
        for placed in &layouts {
            frame_preview(&mut bitmap, A4, placed.placement);
        }
    }
    (bitmap, sheet.turned, layouts)
}

/// 页面矩形在 A4 预览图上占的像素（左、上、右、下），横、纵各按自己的比例四舍五入，和画的时候一样。
fn pixels_of(bitmap: &Bitmap, rect: [f32; 4]) -> [u32; 4] {
    let x = |value: f32| (f64::from(value) * f64::from(bitmap.width()) / f64::from(A4[0])).round();
    let y = |value: f32| (f64::from(value) * f64::from(bitmap.height()) / f64::from(A4[1])).round();
    [x(rect[0]), y(rect[1]), x(rect[2]), y(rect[3])].map(|value| value as u32)
}

fn per_sheet(pages: u32, borders: bool) -> PerSheet {
    PerSheet {
        pages,
        order: PerSheetOrder::Across,
        borders,
    }
}

/// 整页涂成 `color`（`r g b`）的 A4 页。
fn filled(color: &str) -> String {
    format!("{color} rg 0 0 595.28 841.89 re f")
}

const YELLOW: [u8; 3] = [255, 255, 0];

#[test]
fn four_pages_are_drawn_into_their_own_cells() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let contents = [
        filled("1 0 0"),
        filled("0 1 0"),
        filled("0 0 1"),
        filled("1 1 0"),
    ];
    let pages: Vec<(&str, &str)> = contents
        .iter()
        .map(|content| ("[0 0 595.28 841.89]", content.as_str()))
        .collect();
    let doc = Document::load_bytes(&lib, pdf_pages(&pages), None).expect("打开");
    let (bitmap, turned, layouts) = sheet_preview(&doc, per_sheet(4, false), A4_PRINTABLE, 595);
    assert!(!turned);
    assert_eq!((bitmap.width(), bitmap.height()), preview_size(A4, 595));
    // 边距 14.17、间距 8.50：格子 279.2 × 402.5，页缩小到 0.469 倍
    for (layout, color) in layouts.iter().zip([RED, GREEN, BLUE, YELLOW]) {
        assert!((layout.scale - 0.4691).abs() < 0.001, "{}", layout.scale);
        let [left, top, right, bottom] = layout.placement;
        assert_rgb(
            &bitmap,
            595,
            ((left + right) / 2.0, (top + bottom) / 2.0),
            color,
        );
        assert_rgb(&bitmap, 595, (left + 3.0, top + 3.0), color);
        assert_rgb(&bitmap, 595, (right - 3.0, bottom - 3.0), color);
    }
    // 间距里、页边上是白的
    assert_rgb(&bitmap, 595, (297.6, 200.0), WHITE);
    assert_rgb(&bitmap, 595, (150.0, 421.0), WHITE);
    assert_rgb(&bitmap, 595, (7.0, 200.0), WHITE);
}

#[test]
fn a_two_up_page_reads_sideways_with_the_first_page_at_the_bottom() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 第 1 页：显示出来的左上角红、右下角绿；第 2 页整页蓝
    let corners = "1 0 0 rg 0 741.89 100 100 re f\n0 1 0 rg 495.28 0 100 100 re f";
    let blue = filled("0 0 1");
    let doc = Document::load_bytes(
        &lib,
        pdf_pages(&[
            ("[0 0 595.28 841.89]", corners),
            ("[0 0 595.28 841.89]", &blue),
        ]),
        None,
    )
    .expect("打开");
    let printable = [0.0, 0.0, A4[0], A4[1]];
    let (bitmap, turned, layouts) = sheet_preview(&doc, per_sheet(2, false), printable, 595);
    assert!(turned);
    assert!(layouts.iter().all(|layout| layout.rotated));
    // 第 1 页在纸的下半部分，逆时针转过：它的左上角到了左下角，右下角到了右上角
    let [left, top, right, bottom] = layouts[0].placement;
    assert!(
        (top - 425.2).abs() < 0.1 && (bottom - A4[1]).abs() < 0.1,
        "{top} {bottom}"
    );
    assert_rgb(&bitmap, 595, (left + 35.0, bottom - 35.0), RED);
    assert_rgb(&bitmap, 595, (right - 35.0, top + 35.0), GREEN);
    assert_rgb(&bitmap, 595, (left + 35.0, top + 35.0), WHITE);
    assert_rgb(&bitmap, 595, (right - 35.0, bottom - 35.0), WHITE);
    // 第 2 页在上半部分
    assert_rgb(&bitmap, 595, (300.0, 200.0), BLUE);
    assert!((layouts[1].placement[1]).abs() < 0.1);
}

#[test]
fn borders_are_gray_lines_just_inside_each_page_and_empty_cells_stay_white() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 三张 200 pt 见方的白页：4 合 1 时页放大到格子那么宽，上下居中，第 4 格空着
    let blank = [("[0 0 200 200]", ""); 3];
    let doc = Document::load_bytes(&lib, pdf_pages(&blank), None).expect("打开");
    let printable = [0.0, 0.0, A4[0], A4[1]];
    let (bitmap, turned, layouts) = sheet_preview(&doc, per_sheet(4, true), printable, 595);
    assert!(!turned);
    let gray = [128, 128, 128, 255];
    let white = [255, 255, 255, 255];
    for layout in &layouts {
        let [left, top, right, bottom] = pixels_of(&bitmap, layout.placement);
        let (middle_x, middle_y) = ((left + right) / 2, (top + bottom) / 2);
        // 页面矩形最外一圈是灰的，往里一个像素是白的，往外一个像素也是白的
        assert_eq!(bitmap.pixel(left, middle_y), gray);
        assert_eq!(bitmap.pixel(left + 1, middle_y), white);
        assert_eq!(bitmap.pixel(right - 1, middle_y), gray);
        assert_eq!(bitmap.pixel(middle_x, top), gray);
        assert_eq!(bitmap.pixel(middle_x, top + 1), white);
        assert_eq!(bitmap.pixel(middle_x, top - 1), white);
        assert_eq!(bitmap.pixel(middle_x, bottom - 1), gray);
    }
    // 框画在页面上，不画在格子上：格子上沿（页面上面的空白）没有线
    assert_eq!(bitmap.pixel(100, 0), white);
    // 第 4 格什么都没有：右下角那一块整个是白的
    for y in (bitmap.height() / 2 + 4)..bitmap.height() {
        for x in (bitmap.width() / 2 + 4)..bitmap.width() {
            assert_eq!(bitmap.pixel(x, y), white, "({x}, {y})");
        }
    }
}

#[test]
fn a_page_never_paints_outside_its_own_rectangle() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 内容画到页面外面去很远：只有页面里面的看得见
    let spill = "1 0 0 rg -500 -500 2000 2000 re f";
    let doc = Document::load_bytes(&lib, pdf_pages(&[("[0 0 595.28 841.89]", spill); 3]), None)
        .expect("打开");
    let printable = [0.0, 0.0, A4[0], A4[1]];
    let (bitmap, _, layouts) = sheet_preview(&doc, per_sheet(4, false), printable, 595);
    let inside = |x: u32, y: u32| {
        layouts.iter().any(|layout| {
            let [left, top, right, bottom] = pixels_of(&bitmap, layout.placement);
            (left..right).contains(&x) && (top..bottom).contains(&y)
        })
    };
    for y in 0..bitmap.height() {
        for x in 0..bitmap.width() {
            let [b, g, r, _] = bitmap.pixel(x, y);
            let expected = if inside(x, y) { RED } else { WHITE };
            assert_eq!([r, g, b], expected, "({x}, {y})");
        }
    }
}
