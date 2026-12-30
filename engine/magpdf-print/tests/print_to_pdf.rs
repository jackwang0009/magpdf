#![cfg(all(windows, feature = "pdfium"))]
//! 真的往 `Microsoft Print to PDF` 打印，再用 PDFium 打开结果检查：页数、纸张尺寸、内容的位置和颜色、
//! 矢量还是位图；每张纸打印多页时各页在哪一格，重复份数又打双面时送页的先后。机器上没有这台打印机就跳过
//! （打印一行说明）。
//!
//! 这是 Windows 自带的虚拟打印机，端口是 `PORTPROMPT:`：开始打印时本来要弹“另存为”，这里在 `StartDoc`
//! 里直接指定输出文件，不弹窗。后台处理程序在 `EndDoc` 之后才写文件，所以要等文件写完整。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use magpdf_ipc::messages::{
    PerSheet, PerSheetOrder, PrintAnnotations, PrintColor, PrintDuplex, PrintScale, PrintSettings,
};
use magpdf_print::layout::{LayoutInput, layout};
use magpdf_print::nup::{nup_place, nup_sheet};
use magpdf_print::render::{PrintRun, RenderStyle, print_document};
use magpdf_print::win::{prepare, printer_info};
use pdfium_sys::{Bitmap, Document, Library, ObjectKind, RenderOptions};

const PRINTER: &str = "Microsoft Print to PDF";

/// 同一个进程只能有一个 PDFium `Library`，打印机和后台处理程序也不适合同时被几个测试用。
static SERIAL: Mutex<()> = Mutex::new(());
static COUNTER: AtomicU32 = AtomicU32::new(0);

fn installed() -> bool {
    let found = printer_info(PRINTER).is_ok();
    if !found {
        eprintln!("没有 {PRINTER}，跳过");
    }
    found
}

/// 多页 PDF：每页给出 `/MediaBox` 的数组和内容流。
fn pdf(pages: &[(&str, &str)]) -> Vec<u8> {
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
    assemble(&objects)
}

/// 把对象（第 1 个是文档目录）排成一份 PDF。
fn assemble(objects: &[String]) -> Vec<u8> {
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

/// 两页的样张：A4 竖向的第 1 页在 (100..200, 92..142)（从页面左上角量，pt）画一块红色；A4 横向的第 2 页
/// 在 (100..200, 145..195) 画一块蓝色。
fn two_page_sample() -> Vec<u8> {
    pdf(&[
        ("[0 0 595.28 841.89]", "1 0 0 rg 100 700 100 50 re f"),
        ("[0 0 841.89 595.28]", "0 0 1 rg 100 400 100 50 re f"),
    ])
}

/// 200 pt 见方的一页，带一张模板图（`/ImageMask` 的图像，按当前填充色涂）：模板图涂成黑色，在
/// (20..40, 20..40)；正中一块红色 (80..120, 80..120)；右下角一块蓝色 (160..190, 160..190)。都从页面左上角量。
fn stencil_sample() -> Vec<u8> {
    let content = "1 0 0 rg 80 80 40 40 re f\n0 0 1 rg 160 10 30 30 re f\n\
                   0 g q 20 0 0 20 20 160 cm /M Do Q";
    let mask = "0000000000000000>";
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R \
         /Resources << /XObject << /M 5 0 R >> >> >>"
            .to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
        format!(
            "<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ImageMask true \
             /BitsPerComponent 1 /Filter /ASCIIHexDecode /Length {} >>\nstream\n{mask}\nendstream",
            mask.len()
        ),
    ])
}

fn settings(edit: impl FnOnce(&mut PrintSettings)) -> PrintSettings {
    let mut settings = PrintSettings {
        printer: PRINTER.to_owned(),
        devmode: None,
        // 9 是 A4
        paper_id: Some(9),
        copies: 1,
        collate: false,
        scale: PrintScale::Actual,
        duplex: PrintDuplex::None,
        color: PrintColor::Color,
        annotations: PrintAnnotations::DocAndAnnots,
        offset_mm: [0.0, 0.0],
        as_image: false,
        label: false,
        per_sheet: None,
    };
    edit(&mut settings);
    settings
}

/// 等输出文件写完整：存在、以 `%%EOF` 结尾、连续两次看大小没变。
fn wait_for_pdf(path: &Path) -> Vec<u8> {
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut previous = None;
    loop {
        if let Ok(bytes) = std::fs::read(path) {
            let complete = bytes.trim_ascii_end().ends_with(b"%%EOF");
            if complete && previous == Some(bytes.len()) {
                return bytes;
            }
            previous = Some(bytes.len());
        }
        assert!(
            Instant::now() < deadline,
            "等了两分钟，{PRINTER} 还没写出完整的 PDF"
        );
        std::thread::sleep(Duration::from_millis(400));
    }
}

fn temp_output() -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("magpdf-print-test-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("建临时目录");
    dir.join("out.pdf")
}

/// 打印的结果：每页的宽高、72 dpi 的位图、有没有位图对象、有几个路径对象。
struct Printed {
    pages: Vec<PrintedPage>,
    progress: Vec<(u32, u32)>,
    sent: u32,
    /// 打印结果的 PDF。
    pdf: Vec<u8>,
}

struct PrintedPage {
    width: f32,
    height: f32,
    bitmap: Bitmap,
    images: usize,
    paths: usize,
    /// 页面上位图里分辨率最高的那个：像素数除以摆放的大小（dpi）。没有位图是 0。
    image_dpi: f32,
}

/// 用 `settings` 把 `source` 打到 PDF 打印机，等文件写完，再打开检查。
fn print(lib: &Library, source: Vec<u8>, settings: &PrintSettings) -> Printed {
    print_capped(lib, source, settings, None)
}

/// 同上，位图最高按 `max_dpi` 渲染（[`PrintRun::max_dpi`]）。
fn print_capped(
    lib: &Library,
    source: Vec<u8>,
    settings: &PrintSettings,
    max_dpi: Option<u32>,
) -> Printed {
    print_run(lib, source, settings, max_dpi, false, &[])
}

/// 同上，`duplex` 时按打在纸的两面送页（[`PrintRun::duplex`]：Print to PDF 不支持双面，驱动设置仍是单面，只看
/// 程序自己送页的先后），`hidden` 是每一页不打的对象（[`PrintRun::hidden`]）。
fn print_run(
    lib: &Library,
    source: Vec<u8>,
    settings: &PrintSettings,
    max_dpi: Option<u32>,
    duplex: bool,
    hidden: &[Vec<u32>],
) -> Printed {
    let out = temp_output();
    let doc = Document::load_bytes(lib, source, None).expect("打开样张");
    let prepared = prepare(&settings.printer, settings).expect("备好驱动设置");
    let run = PrintRun {
        printer: &settings.printer,
        devmode: &prepared.devmode,
        title: "MagPDF 测试",
        output: Some(&out),
        scale: settings.scale,
        offset_mm: settings.offset_mm,
        per_sheet: settings.per_sheet,
        style: RenderStyle::new(settings.color, settings.annotations, settings.label),
        as_image: settings.as_image,
        max_dpi,
        copies: prepared.software_copies,
        collate: settings.collate,
        duplex,
        hidden,
    };
    let mut progress = Vec::new();
    let sent = print_document(&doc, doc.page_count(), &run, |done, total| {
        progress.push((done, total));
    })
    .expect("打印");
    drop(doc);
    assert!(sent.spool_job > 0, "打印队列给了任务编号");

    let bytes = wait_for_pdf(&out);
    let result = Document::load_bytes(lib, bytes.clone(), None).expect("打开打印结果");
    let pages = (0..result.page_count())
        .map(|index| {
            let page = result.page(index).expect("取页");
            let bitmap = page.render(RenderOptions::default()).expect("渲染");
            let kinds: Vec<ObjectKind> = page.objects().map(|o| o.kind()).collect();
            PrintedPage {
                width: page.width(),
                height: page.height(),
                bitmap,
                images: kinds.iter().filter(|k| **k == ObjectKind::Image).count(),
                paths: kinds.iter().filter(|k| **k == ObjectKind::Path).count(),
                image_dpi: page
                    .objects()
                    .filter_map(|object| {
                        let (width, _) = object.image_pixel_size()?;
                        let matrix = object.matrix()?;
                        let placed = matrix.a.hypot(matrix.b);
                        (placed > 0.0).then(|| width as f32 / placed * 72.0)
                    })
                    .fold(0.0, f32::max),
            }
        })
        .collect();
    let _ = std::fs::remove_dir_all(out.parent().expect("有目录"));
    Printed {
        pages,
        progress,
        sent: sent.pages,
        pdf: bytes,
    }
}

const WHITE: [u8; 3] = [255, 255, 255];

/// 某个像素的 RGB（位图里是 BGRA）。
fn rgb(page: &PrintedPage, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = page.bitmap.pixel(x, y);
    [r, g, b]
}

fn is_close(actual: [u8; 3], expected: [u8; 3], tolerance: u8) -> bool {
    actual
        .iter()
        .zip(expected)
        .all(|(a, e)| a.abs_diff(e) <= tolerance)
}

#[track_caller]
fn assert_color(page: &PrintedPage, x: u32, y: u32, expected: [u8; 3]) {
    let actual = rgb(page, x, y);
    assert!(
        is_close(actual, expected, 12),
        "({x}, {y}) 应该是 {expected:?}，实际是 {actual:?}"
    );
}

const RED: [u8; 3] = [255, 0, 0];
const BLUE: [u8; 3] = [0, 0, 255];

/// 第 1 页（红）的几个检查点，A4 竖向、实际大小、不偏移时。
#[track_caller]
fn assert_page_one(page: &PrintedPage) {
    assert!((page.width - 595.3).abs() < 1.5, "宽 {}", page.width);
    assert!((page.height - 841.9).abs() < 1.5, "高 {}", page.height);
    assert_color(page, 150, 117, RED);
    assert_color(page, 50, 117, WHITE);
    assert_color(page, 150, 200, WHITE);
}

/// 第 2 页（蓝）：横向的页逆时针转 90° 放到竖向的纸上，蓝块从 (100..200, 145..195) 转到
/// (145..195, 642..742)。
#[track_caller]
fn assert_page_two(page: &PrintedPage) {
    assert!((page.width - 595.3).abs() < 1.5, "宽 {}", page.width);
    assert!((page.height - 841.9).abs() < 1.5, "高 {}", page.height);
    assert_color(page, 170, 692, BLUE);
    assert_color(page, 170, 600, WHITE);
    // 要是顺时针转，蓝块会在 (400..450, 100..200)
    assert_color(page, 425, 150, WHITE);
}

#[test]
fn vector_print_keeps_position_paper_size_and_orientation() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let printed = print(&lib, two_page_sample(), &settings(|_| {}));
    assert_eq!(printed.sent, 2);
    assert_eq!(printed.progress, vec![(1, 2), (2, 2)]);
    assert_eq!(printed.pages.len(), 2);
    assert_page_one(&printed.pages[0]);
    assert_page_two(&printed.pages[1]);
    // 矢量：矩形还是路径，没有变成位图
    assert!(
        printed.pages.iter().all(|p| p.images == 0),
        "矢量打印不该有位图"
    );
    assert!(printed.pages.iter().all(|p| p.paths >= 1));
}

#[test]
fn as_image_print_sends_bitmaps_at_the_same_place() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let printed = print(&lib, two_page_sample(), &settings(|s| s.as_image = true));
    assert_eq!(printed.pages.len(), 2);
    assert_page_one(&printed.pages[0]);
    assert_page_two(&printed.pages[1]);
    assert!(
        printed.pages.iter().all(|p| p.images >= 1),
        "作为图像打印每页都该是位图"
    );
}

#[test]
fn low_quality_print_sends_bitmaps_of_at_most_150_dpi() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 没让按图像打印、标签模式要按设备分辨率：有上限时都按它来
    for label in [false, true] {
        let settings = settings(|s| s.label = label);
        let printed = print_capped(&lib, two_page_sample(), &settings, Some(150));
        assert_eq!(printed.pages.len(), 2);
        assert_page_one(&printed.pages[0]);
        assert_page_two(&printed.pages[1]);
        for page in &printed.pages {
            eprintln!("标签模式 {label}：位图 {:.1} dpi", page.image_dpi);
            assert!(page.images >= 1, "要作为图像打印");
            assert!(
                page.image_dpi > 0.0 && page.image_dpi <= 151.0,
                "位图 {} dpi",
                page.image_dpi
            );
        }
    }
}

#[test]
fn label_mode_prints_bitmaps_without_smoothing() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let printed = print(&lib, two_page_sample(), &settings(|s| s.label = true));
    assert_eq!(printed.pages.len(), 2);
    assert_page_one(&printed.pages[0]);
    assert_page_two(&printed.pages[1]);
    assert!(printed.pages.iter().all(|p| p.images >= 1));
}

#[test]
fn gray_print_turns_colors_into_gray_in_both_paths() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    for as_image in [false, true] {
        let printed = print(
            &lib,
            two_page_sample(),
            &settings(|s| {
                s.color = PrintColor::Gray;
                s.as_image = as_image;
            }),
        );
        let red = rgb(&printed.pages[0], 150, 117);
        assert!(
            red[0].abs_diff(red[1]) <= 3 && red[1].abs_diff(red[2]) <= 3,
            "as_image={as_image}：红块应该变成灰色，实际 {red:?}"
        );
        assert!(
            red[0] < 200,
            "as_image={as_image}：灰色不该是白的，实际 {red:?}"
        );
        assert_color(&printed.pages[0], 50, 117, WHITE);
    }
}

#[test]
fn copies_are_repeated_in_collated_or_page_by_page_order() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let order = |printed: &Printed| -> String {
        printed
            .pages
            .iter()
            .map(|page| {
                if is_close(rgb(page, 150, 117), RED, 12) {
                    '1'
                } else if is_close(rgb(page, 170, 692), BLUE, 12) {
                    '2'
                } else {
                    '?'
                }
            })
            .collect()
    };
    let collated = print(
        &lib,
        two_page_sample(),
        &settings(|s| {
            s.copies = 2;
            s.collate = true;
        }),
    );
    assert_eq!(order(&collated), "1212");
    assert_eq!(collated.sent, 2, "几份只算一遍");
    let uncollated = print(
        &lib,
        two_page_sample(),
        &settings(|s| {
            s.copies = 2;
            s.collate = false;
        }),
    );
    assert_eq!(order(&uncollated), "1122");
}

#[test]
fn offset_and_fit_scale_follow_the_layout() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");

    // 往右 10 mm、往下 5 mm：红块从 (100..200, 92..142) 挪到 (128.3..228.3, 106.2..156.2)
    let shifted = print(
        &lib,
        two_page_sample(),
        &settings(|s| s.offset_mm = [10.0, 5.0]),
    );
    let page = &shifted.pages[0];
    // 原来红块盖着、现在空了的左上角；挪过去之后新盖住的右下角；两边都盖着的中间
    assert_color(page, 105, 100, WHITE);
    assert_color(page, 215, 150, RED);
    assert_color(page, 180, 131, RED);
    assert_color(page, 120, 131, WHITE);

    // A5 的页放大到 A4：排版算出来的位置要和实际打出来的一致
    let a5 = pdf(&[("[0 0 419.53 595.28]", "1 0 0 rg 100 500 100 50 re f")]);
    let printed = print(&lib, a5, &settings(|s| s.scale = PrintScale::Fit));
    let geometry = {
        let prepared = prepare(PRINTER, &settings(|_| {})).expect("备好驱动设置");
        magpdf_print::win::device_geometry(PRINTER, &prepared.devmode).expect("纸张尺寸")
    };
    let placed = layout(&LayoutInput {
        page: [419.53, 595.28],
        paper: geometry.paper_pt(),
        printable: geometry.printable_pt(),
        scale: PrintScale::Fit,
        offset_mm: [0.0, 0.0],
    })
    .expect("排版");
    assert!(
        placed.scale > 1.3,
        "A5 放到 A4 要放大，实际 {}",
        placed.scale
    );
    let [left, top, ..] = placed.placement;
    // 红块在 A5 页上的 (100..200, 45.28..95.28)，放大后的中心
    let center_x = left + 150.0 * placed.scale;
    let center_y = top + 70.28 * placed.scale;
    assert_color(&printed.pages[0], center_x as u32, center_y as u32, RED);
    // 放大后红块变宽：中心往右 40 pt 还在里面，往右 60×倍数 就出去了
    assert_color(
        &printed.pages[0],
        (center_x + 40.0 * placed.scale) as u32,
        center_y as u32,
        RED,
    );
    assert_color(
        &printed.pages[0],
        (center_x + 60.0 * placed.scale) as u32,
        center_y as u32,
        WHITE,
    );
}

/// 带模板图的页，PDFium 矢量打印时不直接往设备上画：先把整页画成一张和页面一样大的位图，再送到设备上
/// （`FPDF_RenderPage` 里 `bNewBitmap` 那条路；带特殊混合模式、蒙版很多的页也走它）。页面的左上角不在设备原点
/// （小页在大纸上居中、适合纸张时长宽比不一样）时，那张位图贴在设备原点、页面在位图里又往右下挪了一遍，右边、
/// 下边就打不出来；`PrintDc::render_page` 把设备的原点挪到页面左上角来避开。
#[test]
fn page_with_a_stencil_image_is_printed_whole_away_from_the_device_origin() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let printed = print(&lib, stencil_sample(), &settings(|_| {}));
    let geometry = {
        let prepared = prepare(PRINTER, &settings(|_| {})).expect("备好驱动设置");
        magpdf_print::win::device_geometry(PRINTER, &prepared.devmode).expect("纸张尺寸")
    };
    let placed = layout(&LayoutInput {
        page: [200.0, 200.0],
        paper: geometry.paper_pt(),
        printable: geometry.printable_pt(),
        scale: PrintScale::Actual,
        offset_mm: [0.0, 0.0],
    })
    .expect("排版");
    let [left, top, ..] = placed.placement;
    assert!(
        left > 150.0 && top > 250.0,
        "200 pt 见方的页在 A4 上居中，离纸的左上角应该很远，实际 {left}、{top}"
    );
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    let at = |x: f32, y: f32| ((left + x) as u32, (top + y) as u32);
    let (x, y) = at(30.0, 30.0);
    assert_color(page, x, y, [0, 0, 0]);
    let (x, y) = at(100.0, 100.0);
    assert_color(page, x, y, RED);
    let (x, y) = at(175.0, 175.0);
    assert_color(page, x, y, BLUE);
    // 色块之间、页面外面都是白的
    let (x, y) = at(140.0, 140.0);
    assert_color(page, x, y, WHITE);
    let (x, y) = at(-30.0, 100.0);
    assert_color(page, x, y, WHITE);
    assert_color(page, 30, 30, WHITE);
    // 这种页确实是整页变成位图送出去的；不是的话，这条测试就没有走到要测的那条路
    assert!(page.images >= 1, "带模板图的页应该是按位图送的");
}

/// 带混合模式的页和带模板图的一样整页按位图送：单页居中时也要画全。
#[test]
fn page_with_a_blend_mode_is_printed_whole_away_from_the_device_origin() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 200 pt 见方：蓝底，右下角用 `Screen` 画红块（叠成品红）
    let content = "0 0 1 rg 0 0 200 200 re f\n/G gs\n1 0 0 rg 150 0 50 50 re f";
    let source = assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R \
         /Resources << /ExtGState << /G << /BM /Screen >> >> >> >>"
            .to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
    ]);
    let printed = print(&lib, source, &settings(|_| {}));
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    // 200 pt 见方的页居中放在 A4 上
    let (left, top) = ((page.width - 200.0) / 2.0, (page.height - 200.0) / 2.0);
    let at = |x: f32, y: f32| ((left + x) as u32, (top + y) as u32);
    for (x, y, color) in [
        (10.0, 10.0, BLUE),
        (190.0, 10.0, BLUE),
        (100.0, 100.0, BLUE),
        (175.0, 175.0, [255, 0, 255]),
        (195.0, 195.0, [255, 0, 255]),
        (-10.0, 100.0, WHITE),
        (210.0, 100.0, WHITE),
    ] {
        let (x, y) = at(x, y);
        assert_color(page, x, y, color);
    }
    assert!(page.images >= 1, "带混合模式的页应该是按位图送的");
}

#[test]
fn printing_to_a_missing_folder_fails_without_leaving_a_job() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, two_page_sample(), None).expect("打开样张");
    let settings = settings(|_| {});
    let prepared = prepare(PRINTER, &settings).expect("备好驱动设置");
    let missing = std::env::temp_dir()
        .join("magpdf-不存在的文件夹-xyz")
        .join("out.pdf");
    let run = PrintRun {
        printer: PRINTER,
        devmode: &prepared.devmode,
        title: "MagPDF 测试",
        output: Some(&missing),
        scale: PrintScale::Actual,
        offset_mm: [0.0, 0.0],
        per_sheet: None,
        style: RenderStyle::new(PrintColor::Color, PrintAnnotations::DocAndAnnots, false),
        as_image: false,
        max_dpi: None,
        copies: 1,
        collate: false,
        duplex: false,
        hidden: &[],
    };
    let result = print_document(&doc, doc.page_count(), &run, |_, _| {});
    let error = result.expect_err("文件夹不存在，应该失败");
    eprintln!("输出文件夹不存在时的报错：{error}");
    assert!(!missing.exists());
}

#[test]
fn driver_facts_match_what_the_printing_code_assumes() {
    if !installed() {
        return;
    }
    let caps = magpdf_print::win::capabilities(PRINTER, None).expect("能力");
    let prepared = prepare(
        PRINTER,
        &settings(|s| {
            s.copies = 3;
            s.collate = true;
        }),
    )
    .expect("备好驱动设置");
    let geometry =
        magpdf_print::win::device_geometry(PRINTER, &prepared.devmode).expect("纸张尺寸");
    eprintln!(
        "{PRINTER}：纸张 {} 种，双面 {}，彩色 {}，逐份 {}，最多 {} 份；驱动设置份数 {}，自己重复 {} 份；\
         dpi {:?}，整张纸 {:?} 像素，可打印区域起点 {:?}、大小 {:?}",
        caps.papers.len(),
        caps.duplex,
        caps.color,
        caps.collate,
        caps.max_copies,
        prepared.devmode.copies(),
        prepared.software_copies,
        geometry.dpi,
        geometry.paper_px,
        geometry.origin_px,
        geometry.printable_px,
    );
    assert!(geometry.dpi[0] >= 300);
    assert!(geometry.printable_px[0] <= geometry.paper_px[0]);
    assert!(geometry.printable_px[1] <= geometry.paper_px[1]);
    // 份数要么交给驱动（驱动设置里是 3 份，自己重复 1 份），要么自己重复（驱动设置里是 1 份）
    assert_eq!(prepared.devmode.copies() * prepared.software_copies, 3);
}

// ---- 每张纸打印多页 ----

const GREEN: [u8; 3] = [0, 255, 0];
const YELLOW: [u8; 3] = [255, 255, 0];
const A4_BOX: &str = "[0 0 595.28 841.89]";

/// 整页涂成 `color`（`r g b`）的 A4 页的内容。
fn filled(color: &str) -> String {
    format!("{color} rg 0 0 595.28 841.89 re f")
}

/// 整页涂色的 A4 页拼成的文档。
fn colored(colors: &[&str]) -> Vec<u8> {
    let contents: Vec<String> = colors.iter().map(|color| filled(color)).collect();
    let pages: Vec<(&str, &str)> = contents
        .iter()
        .map(|content| (A4_BOX, content.as_str()))
        .collect();
    pdf(&pages)
}

fn per_sheet(pages: u32, order: PerSheetOrder) -> PerSheet {
    PerSheet {
        pages,
        order,
        borders: false,
    }
}

/// 一张纸打几页时第 `slot` 格里的 A4 页落在纸上哪里（左、上、右、下，pt），和打印用的是同一对函数。
fn a4_cell(per_sheet: PerSheet, slot: u32, offset_mm: [f32; 2]) -> [f32; 4] {
    let prepared = prepare(PRINTER, &settings(|_| {})).expect("备好驱动设置");
    let geometry =
        magpdf_print::win::device_geometry(PRINTER, &prepared.devmode).expect("纸张尺寸");
    let a4 = [595.28, 841.89];
    let sheet =
        nup_sheet(geometry.paper_pt(), geometry.printable_pt(), per_sheet, a4).expect("分格");
    nup_place(&sheet, slot, a4, geometry.printable_pt(), offset_mm)
        .expect("排版")
        .placement
}

/// A4 页上从左上角量的点 `(x, y)` 打到纸上哪个点：页落在 `cell` 里，`turned` 时逆时针转了 90°。
fn on_paper(cell: [f32; 4], turned: bool, x: f32, y: f32) -> (u32, u32) {
    let [left, top, right, _] = cell;
    let (paper_x, paper_y) = if turned {
        let scale = (right - left) / 841.89;
        (left + y * scale, top + (595.28 - x) * scale)
    } else {
        let scale = (right - left) / 595.28;
        (left + x * scale, top + y * scale)
    };
    (paper_x as u32, paper_y as u32)
}

#[track_caller]
fn assert_at(page: &PrintedPage, (x, y): (u32, u32), expected: [u8; 3]) {
    assert_color(page, x, y, expected);
}

#[test]
fn four_up_pages_land_in_their_cells_in_either_order() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 纸分成四块，各块中心：左上、右上、左下、右下
    let centers = [(150, 210), (445, 210), (150, 630), (445, 630)];
    for (order, expected) in [
        (PerSheetOrder::Across, [RED, GREEN, BLUE, YELLOW]),
        (PerSheetOrder::Down, [RED, BLUE, GREEN, YELLOW]),
    ] {
        let source = colored(&["1 0 0", "0 1 0", "0 0 1", "1 1 0"]);
        let printed = print(
            &lib,
            source,
            &settings(|s| s.per_sheet = Some(per_sheet(4, order))),
        );
        assert_eq!(printed.sent, 4);
        assert_eq!(printed.progress, vec![(1, 1)]);
        assert_eq!(printed.pages.len(), 1);
        let page = &printed.pages[0];
        for (center, color) in centers.into_iter().zip(expected) {
            assert_at(page, center, color);
        }
        // 两列、两行之间空着
        assert_at(page, (297, 210), WHITE);
        assert_at(page, (150, 421), WHITE);
        // 矢量页还是矢量
        assert_eq!(page.images, 0, "整页涂色的页不该变成位图");
    }
}

#[test]
fn two_up_turns_the_sheet_so_the_first_page_is_at_the_bottom() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 第 1 页：显示出来的左上角红、右下角绿；第 2 页整页蓝
    let corners = "1 0 0 rg 0 741.89 100 100 re f\n0 1 0 rg 495.28 0 100 100 re f";
    let blue = filled("0 0 1");
    let source = pdf(&[(A4_BOX, corners), (A4_BOX, &blue)]);
    let printed = print(
        &lib,
        source,
        &settings(|s| s.per_sheet = Some(per_sheet(2, PerSheetOrder::Across))),
    );
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    // 纸是竖的；第 1 页在下半张、逆时针转过：它的左上角到了左下角、右下角到了右上角（各大约 70 pt 见方）
    assert!(page.height > page.width);
    assert_at(page, (38, 805), RED);
    assert_at(page, (557, 460), GREEN);
    assert_at(page, (38, 460), WHITE);
    assert_at(page, (557, 805), WHITE);
    // 第 2 页在上半张
    assert_at(page, (297, 200), BLUE);
    assert_at(page, (38, 38), BLUE);
    assert_at(page, (557, 380), BLUE);
}

/// 模板图（`/ImageMask`）和混合模式（`/BM /Screen`）的两页放在第 2、第 4 格：这两种页 PDFium 整页画成位图送出去
/// （见 [`page_with_a_stencil_image_is_printed_whole_away_from_the_device_origin`]），要落在自己的格子里、不缺边。
#[test]
fn bitmap_pages_are_whole_in_the_second_and_fourth_cells() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let printed = print(
        &lib,
        bitmap_pages_sample(),
        &settings(|s| s.per_sheet = Some(per_sheet(4, PerSheetOrder::Across))),
    );
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    let cells =
        [0, 1, 2, 3].map(|slot| a4_cell(per_sheet(4, PerSheetOrder::Across), slot, [0.0, 0.0]));
    // 第 1、3 页是整页涂色
    assert_at(page, on_paper(cells[0], false, 297.0, 420.0), YELLOW);
    assert_at(page, on_paper(cells[2], false, 297.0, 420.0), GREEN);
    // 第 2 页：左上角的模板图（黑）、正中的红块、右下角的蓝块
    assert_at(page, on_paper(cells[1], false, 80.0, 80.0), [0, 0, 0]);
    assert_at(page, on_paper(cells[1], false, 297.0, 420.0), RED);
    assert_at(page, on_paper(cells[1], false, 520.0, 767.0), BLUE);
    assert_at(page, on_paper(cells[1], false, 297.0, 150.0), WHITE);
    // 第 4 页：蓝底，正中红色方块叠成品红，右下角绿色方块叠成青色
    assert_at(page, on_paper(cells[3], false, 40.0, 40.0), BLUE);
    assert_at(page, on_paper(cells[3], false, 297.0, 441.0), [255, 0, 255]);
    assert_at(page, on_paper(cells[3], false, 520.0, 767.0), [0, 255, 255]);
    assert_at(page, on_paper(cells[3], false, 560.0, 810.0), [0, 255, 255]);
    // 两页确实是按位图送的
    assert!(page.images >= 2, "位图 {} 张", page.images);
}

/// 整页按位图送的页，位图和页面一样大。偏移让页面的上边伸出纸外时，设备原点只能挪到纸边，位图超出页面下边的那
/// 一条空白会落到下面那一格上：下面那一格要是先画好了，就被它盖掉一条。所以一面上的页按格子在真纸上从上到下、
/// 从左到右画（`NupSheet::draw_order`），空白只落在还没画的地方。
#[test]
fn a_bitmap_page_pushed_past_the_paper_edge_does_not_paint_over_its_neighbour() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    // 2 页一张、纸横着读：第 1 页（整页红）在下半张，第 2 页（带模板图）在上半张。整张往上挪 20 mm
    let red = filled("1 0 0");
    let source = stencil_pages(&red);
    let offset = [0.0, -20.0];
    let printed = print(
        &lib,
        source,
        &settings(|s| {
            s.per_sheet = Some(per_sheet(2, PerSheetOrder::Across));
            s.offset_mm = offset;
        }),
    );
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    let [below, above] =
        [0, 1].map(|slot| a4_cell(per_sheet(2, PerSheetOrder::Across), slot, offset));
    assert!(
        above[1] < -40.0 && below[1] > above[3],
        "{above:?} {below:?}"
    );
    assert_at(page, on_paper(above, true, 80.0, 80.0), [0, 0, 0]);
    // 下面那一格最靠近上面那一格的一条：上面那张位图要是没挡住，这里是白的
    let [left, top, right, _] = below;
    for x in [left + 10.0, (left + right) / 2.0, right - 10.0] {
        assert_at(page, (x as u32, (top + 4.0) as u32), RED);
        assert_at(page, (x as u32, (top + 40.0) as u32), RED);
    }
    assert!(page.images >= 1, "带模板图的页应该是按位图送的");
}

/// 每张纸打印多页时的边框：页面矩形里面一圈灰线。
#[test]
fn borders_are_printed_just_inside_each_page() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let blank = pdf(&[(A4_BOX, ""); 4]);
    let mut four = per_sheet(4, PerSheetOrder::Across);
    four.borders = true;
    let printed = print(&lib, blank, &settings(|s| s.per_sheet = Some(four)));
    assert_eq!(printed.pages.len(), 1);
    // 线只有 0.24 pt 宽，72 dpi 下看不出来，按 288 dpi 画
    let result = Document::load_bytes(&lib, printed.pdf, None).expect("打开打印结果");
    let bitmap = result
        .page(0)
        .expect("取页")
        .render(RenderOptions::dpi(288.0))
        .expect("渲染");
    // 在 `(x, y)`（pt）处沿 `(dx, dy)` 方向前后 1 pt 里最暗的灰度（右边、下边贴着纸边时不超出位图）
    let darkest = |x: f32, y: f32, dx: f32, dy: f32| {
        (-8..=8)
            .map(|step| {
                let at = |v: f32, d: f32, size: u32| {
                    ((v * 4.0 + d * step as f32 / 2.0) as u32).min(size - 1)
                };
                bitmap.pixel(at(x, dx, bitmap.width()), at(y, dy, bitmap.height()))[0]
            })
            .min()
            .expect("有像素")
    };
    for slot in 0..4 {
        let [left, top, right, bottom] = a4_cell(four, slot, [0.0, 0.0]);
        let (middle_x, middle_y) = ((left + right) / 2.0, (top + bottom) / 2.0);
        for (x, y, dx, dy) in [
            (left, middle_y, 1.0, 0.0),
            (right, middle_y, 1.0, 0.0),
            (middle_x, top, 0.0, 1.0),
            (middle_x, bottom, 0.0, 1.0),
        ] {
            let value = darkest(x, y, dx, dy);
            assert!(
                (60..200).contains(&value),
                "第 {slot} 格 ({x}, {y})：{value}"
            );
        }
        assert_eq!(darkest(middle_x, middle_y, 1.0, 0.0), 255);
    }
}

/// 每张纸打印多页时作为图像、灰度、藏起来的对象照样逐页起作用。
#[test]
fn image_gray_and_hidden_objects_apply_to_each_page_on_the_sheet() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    let chosen = settings(|s| {
        s.per_sheet = Some(per_sheet(4, PerSheetOrder::Across));
        s.as_image = true;
        s.color = PrintColor::Gray;
    });
    // 第 2 页的色块藏起来
    let hidden = [Vec::new(), vec![0], Vec::new(), Vec::new()];
    let source = colored(&["1 0 0", "0 1 0", "0 0 1", "1 1 0"]);
    let printed = print_run(&lib, source, &chosen, None, false, &hidden);
    assert_eq!(printed.pages.len(), 1);
    let page = &printed.pages[0];
    // 按亮度换成灰：红 76、蓝 29、黄 226
    assert_at(page, (150, 210), [76, 76, 76]);
    assert_at(page, (445, 210), WHITE);
    assert_at(page, (150, 630), [29, 29, 29]);
    assert_at(page, (445, 630), [226, 226, 226]);
    assert!(page.images >= 3, "位图 {} 张", page.images);
    assert_eq!(page.paths, 0, "作为图像打印不该有路径");
}

/// 重复份数又打双面（Print to PDF 不支持双面，这里只看程序送页的先后）：逐份时每份从新的一张纸开始，面数是单数
/// 的后面补一张空白面；不逐份时按一张纸的正反面重复。
#[test]
fn duplex_copies_keep_front_and_back_together() {
    if !installed() {
        return;
    }
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().expect("PDFium");
    for (collate, expected) in [
        (true, [RED, GREEN, BLUE, WHITE, RED, GREEN, BLUE]),
        (false, [RED, GREEN, RED, GREEN, BLUE, WHITE, BLUE]),
    ] {
        let source = colored(&["1 0 0", "0 1 0", "0 0 1"]);
        let chosen = settings(|s| {
            s.copies = 2;
            s.collate = collate;
        });
        let printed = print_run(&lib, source, &chosen, None, true, &[]);
        assert_eq!(printed.sent, 3);
        let total = expected.len() as u32;
        assert_eq!(
            printed.progress,
            (1..=total).map(|done| (done, total)).collect::<Vec<_>>()
        );
        assert_eq!(printed.pages.len(), expected.len(), "逐份 {collate}");
        for (index, (page, color)) in printed.pages.iter().zip(expected).enumerate() {
            let actual = rgb(page, 297, 420);
            assert!(
                is_close(actual, color, 12),
                "逐份 {collate} 第 {} 面应该是 {color:?}，实际 {actual:?}",
                index + 1
            );
        }
    }
}

/// 四页 A4：整页黄、带模板图、整页绿、带混合模式。第 2 页左上角一块模板图（黑）、正中红块、右下角蓝块；第 4 页
/// 蓝底上用 `Screen` 画正中的红块和右下角的绿块。
fn bitmap_pages_sample() -> Vec<u8> {
    let yellow = filled("1 1 0");
    let green = filled("0 1 0");
    let blend = "0 0 1 rg 0 0 595.28 841.89 re f\n/G gs\n1 0 0 rg 150 300 300 200 re f\n\
                 0 1 0 rg 450 0 145.28 120 re f";
    let mask = "0000000000000000>";
    let stream = |content: &str| {
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
    };
    let page = |contents: u32, resources: &str| {
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {A4_BOX} /Contents {contents} 0 R \
             /Resources << {resources} >> >>"
        )
    };
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R 9 0 R] /Count 4 >>".to_owned(),
        page(4, ""),
        stream(&yellow),
        page(6, "/XObject << /M 11 0 R >>"),
        stream(STENCIL_PAGE),
        page(8, ""),
        stream(&green),
        page(10, "/ExtGState << /G << /BM /Screen >> >>"),
        stream(blend),
        format!(
            "<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ImageMask true \
             /BitsPerComponent 1 /Filter /ASCIIHexDecode /Length {} >>\nstream\n{mask}\nendstream",
            mask.len()
        ),
    ])
}

/// 两页 A4：`first` 画的一页和带模板图的一页（[`STENCIL_PAGE`]）。
fn stencil_pages(first: &str) -> Vec<u8> {
    let mask = "0000000000000000>";
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".to_owned(),
        format!("<< /Type /Page /Parent 2 0 R /MediaBox {A4_BOX} /Contents 4 0 R >>"),
        format!("<< /Length {} >>\nstream\n{first}\nendstream", first.len()),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox {A4_BOX} /Contents 6 0 R \
             /Resources << /XObject << /M 7 0 R >> >> >>"
        ),
        format!(
            "<< /Length {} >>\nstream\n{STENCIL_PAGE}\nendstream",
            STENCIL_PAGE.len()
        ),
        format!(
            "<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ImageMask true \
             /BitsPerComponent 1 /Filter /ASCIIHexDecode /Length {} >>\nstream\n{mask}\nendstream",
            mask.len()
        ),
    ])
}

/// 带模板图的 A4 页的内容（`/M` 是那张模板图）：模板图涂成黑色，在左上角 (30..130, 30..130)；正中红块
/// (247..347, 371..471)；右下角蓝块 (475..565, 722..812)。都从页面左上角量。
const STENCIL_PAGE: &str = "1 0 0 rg 247.64 370.94 100 100 re f\n0 0 1 rg 475 30 90 90 re f\n\
                            0 g q 100 0 0 100 30 711.89 cm /M Do Q";
