#![cfg(all(windows, feature = "pdfium"))]
//! 真的往 `Microsoft Print to PDF` 打印，再用 PDFium 打开结果检查：页数、纸张尺寸、内容的位置和颜色、
//! 矢量还是位图。机器上没有这台打印机就跳过（打印一行说明）。
//!
//! 这是 Windows 自带的虚拟打印机，端口是 `PORTPROMPT:`：开始打印时本来要弹“另存为”，这里在 `StartDoc`
//! 里直接指定输出文件，不弹窗。后台处理程序在 `EndDoc` 之后才写文件，所以要等文件写完整。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use magpdf_ipc::messages::{PrintAnnotations, PrintColor, PrintDuplex, PrintScale, PrintSettings};
use magpdf_print::layout::{LayoutInput, layout};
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
        style: RenderStyle::new(settings.color, settings.annotations, settings.label),
        as_image: settings.as_image,
        max_dpi,
        copies: prepared.software_copies,
        collate: settings.collate,
        hidden: &[],
    };
    let mut progress = Vec::new();
    let sent = print_document(&doc, doc.page_count(), &run, |done, total| {
        progress.push((done, total));
    })
    .expect("打印");
    drop(doc);
    assert!(sent.spool_job > 0, "打印队列给了任务编号");

    let bytes = wait_for_pdf(&out);
    let result = Document::load_bytes(lib, bytes, None).expect("打开打印结果");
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
        style: RenderStyle::new(PrintColor::Color, PrintAnnotations::DocAndAnnots, false),
        as_image: false,
        max_dpi: None,
        copies: 1,
        collate: false,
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
