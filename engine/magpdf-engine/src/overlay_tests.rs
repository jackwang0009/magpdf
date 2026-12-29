//! 套打底图（[`crate::overlay`]）的测试：从 PDF、图片做出套打文档，以及做出来之后锁定、层级、存盘、复制、批量
//! 生成、拆分时底图是不是一直锁着、打印不出来。

use std::sync::Arc;

use image::codecs::jpeg::{JpegEncoder, PixelDensity};
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use magpdf_content::pdf::overlay::{has_backdrop, register};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::pdf::{PdfDict, PdfDocument, PdfObject};
use magpdf_ipc::messages::{BatchTableData, BatchTableDataRow};
use pdfium_sys::{
    Bitmap, Document, Library, Matrix, ObjectKind, PageObject, Rect, RenderFlags, Rgba, SaveFlags,
};

use crate::batch::{self, SerialBatch};
use crate::component::{ComponentKind, ComponentSpec, OwnedValue};
use crate::edit::{EditError, HitMode, ObjectId, Session, TextScope, ZOrder};
use crate::overlay::{Base, BaseCut, OverlayError, create};
use crate::scan_page::PageKind;
use crate::split::{self, Grid, Margins};

const WHITE: u32 = 0xFFFF_FFFF;
/// 打印用途的渲染：打印时关掉的图层不画。
const PRINT: RenderFlags = RenderFlags::PRINTING.union(RenderFlags::ANNOT);
/// 屏幕显示（画批注）。
const SCREEN: RenderFlags = RenderFlags::ANNOT;

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

// ---- 现做的样本 ----

/// 手写一份 PDF：`objects[i]` 是第 i + 1 号对象，1 号是文档目录；`trailer` 是文件尾字典里另外的项。
fn raw_pdf(objects: &[String], trailer: &str) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {size} /Root 1 0 R {trailer} >>\nstartxref\n{xref}\n%%EOF\n")
            .as_bytes(),
    );
    out
}

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 两页的“空白单据”：第 1 页整页黑色，用来确认取的是第 2 页。第 2 页的可见区域是 `[20 30 220 330]`（不从原点
/// 开始，200 × 300 pt），转 `rotate` 度；上面有红、绿、蓝三块、一行字、一块默认显示的图层里的灰色，还有一个
/// 品红色的批注。
fn form_pdf(rotate: u32) -> Vec<u8> {
    let content = "1 0 0 rg 40 50 60 60 re f 0 0.6 0 rg 150 60 50 40 re f 0 0 1 rg 40 250 60 60 re f\n\
        /OC /L BDC 0.5 g 100 150 60 30 re f EMC BT /F 14 Tf 0 g 50 200 Td (BLANK FORM) Tj ET";
    let page = format!(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 260 360] /CropBox [20 30 220 330] \
         /Rotate {rotate} /Contents 6 0 R /Resources << /Font << /F 7 0 R >> \
         /Properties << /L 9 0 R >> >> /Annots [8 0 R] >>"
    );
    raw_pdf(
        &[
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [9 0 R] /D << >> >> >>"
                .to_owned(),
            "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>".to_owned(),
            stream("", "0 g 0 0 100 100 re f"),
            page,
            stream("", content),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            "<< /Type /Annot /Subtype /Square /Rect [150 230 200 280] /F 4 /AP << /N 10 0 R >> >>"
                .to_owned(),
            "<< /Type /OCG /Name (grid) >>".to_owned(),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 50 50]",
                "1 0 1 rg 0 0 50 50 re f",
            ),
        ],
        "",
    )
}

/// 一页 200 × 300 的单据：上面一块红色（用户坐标 y 200–260），下面一块蓝色（y 20–80）。
fn plain_form() -> Vec<u8> {
    raw_pdf(
        &[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R >>".to_owned(),
            stream("", "1 0 0 rg 20 200 60 60 re f 0 0 1 rg 120 20 60 60 re f"),
        ],
        "",
    )
}

fn jpeg(
    (width, height): (u32, u32),
    density: Option<PixelDensity>,
    pixel: impl Fn(u32, u32) -> [u8; 3],
) -> Vec<u8> {
    let data: Vec<u8> = (0..height)
        .flat_map(|y| (0..width).map(move |x| (x, y)))
        .flat_map(|(x, y)| pixel(x, y))
        .collect();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, 95);
    if let Some(density) = density {
        encoder.set_pixel_density(density);
    }
    encoder
        .encode(&data, width, height, ExtendedColorType::Rgb8)
        .expect("编码 JPEG");
    out
}

fn png((width, height): (u32, u32), pixel: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
    let data: Vec<u8> = (0..height)
        .flat_map(|y| (0..width).map(move |x| (x, y)))
        .flat_map(|(x, y)| pixel(x, y))
        .collect();
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&data, width, height, ExtendedColorType::Rgba8)
        .expect("编码 PNG");
    out
}

/// 一个 EXIF 段（APP1）：TIFF 头加第 0 个 IFD，`entries` 是 `(标签, 类型, 值)`；有理数（类型 5）的值放在 IFD
/// 后面，写成 `值/1`。插在 SOI 后面。
fn with_exif(jpeg: &[u8], entries: &[(u16, u16, u32)]) -> Vec<u8> {
    let directory_end = 8 + 2 + entries.len() * 12 + 4;
    let mut tiff = b"II*\0".to_vec();
    tiff.extend_from_slice(&8u32.to_le_bytes());
    tiff.extend_from_slice(&u16::try_from(entries.len()).unwrap().to_le_bytes());
    let mut rationals = Vec::new();
    for &(tag, kind, value) in entries {
        tiff.extend_from_slice(&tag.to_le_bytes());
        tiff.extend_from_slice(&kind.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        if kind == 5 {
            let at = u32::try_from(directory_end + rationals.len()).unwrap();
            tiff.extend_from_slice(&at.to_le_bytes());
            rationals.extend_from_slice(&value.to_le_bytes());
            rationals.extend_from_slice(&1u32.to_le_bytes());
        } else {
            tiff.extend_from_slice(&u16::try_from(value).unwrap().to_le_bytes());
            tiff.extend_from_slice(&[0, 0]);
        }
    }
    tiff.extend_from_slice(&0u32.to_le_bytes());
    tiff.extend_from_slice(&rationals);
    let mut out = jpeg[..2].to_vec();
    out.extend_from_slice(&[0xFF, 0xE1]);
    out.extend_from_slice(&u16::try_from(tiff.len() + 8).unwrap().to_be_bytes());
    out.extend_from_slice(b"Exif\0\0");
    out.extend_from_slice(&tiff);
    out.extend_from_slice(&jpeg[2..]);
    out
}

// ---- 渲染和比较 ----

/// 按 `scale`（像素/pt）渲染第 `page` 页。
fn render(doc: &Document<'_>, page: usize, flags: RenderFlags, scale: f32) -> Bitmap {
    let page = doc.page(page).expect("页");
    let pixels = |side: f32| (side * scale).round() as u32;
    page.render_to_size(pixels(page.width()), pixels(page.height()), flags, WHITE)
        .expect("渲染")
}

fn rgb(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = bitmap.pixel(x, y);
    [r, g, b]
}

fn count(bitmap: &Bitmap, test: impl Fn([u8; 3]) -> bool) -> usize {
    (0..bitmap.height())
        .flat_map(|y| (0..bitmap.width()).map(move |x| (x, y)))
        .filter(|&(x, y)| test(rgb(bitmap, x, y)))
        .count()
}

fn is_ink(pixel: [u8; 3]) -> bool {
    pixel.iter().any(|&channel| channel < 250)
}

/// 颜色鲜的：底图上的红、绿、蓝、品红是，套打上去的东西（黑白灰）不是。
fn is_colored(pixel: [u8; 3]) -> bool {
    let max = pixel.iter().max().copied().unwrap_or_default();
    let min = pixel.iter().min().copied().unwrap_or_default();
    max - min > 96
}

fn is_magenta([r, g, b]: [u8; 3]) -> bool {
    r > 200 && g < 60 && b > 200
}

fn near(actual: [u8; 3], expected: [u8; 3]) -> bool {
    actual
        .iter()
        .zip(expected)
        .all(|(&a, e)| a.abs_diff(e) <= 48)
}

const RED: [u8; 3] = [255, 0, 0];
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const PAPER: [u8; 3] = [255, 255, 255];

/// `source` 里从 `(left, top)` 起和 `new` 一样大的那一块，和 `new` 有几个像素不一样（某个通道差 48 以上），
/// 以及 `new` 里有几个不是白的像素。
fn compare_region(source: &Bitmap, (left, top): (u32, u32), new: &Bitmap) -> (usize, usize) {
    let different = (0..new.height())
        .flat_map(|y| (0..new.width()).map(move |x| (x, y)))
        .filter(|&(x, y)| !near(rgb(new, x, y), rgb(source, left + x, top + y)))
        .count();
    (different, count(new, is_ink))
}

fn load<'lib>(lib: &'lib Library, bytes: &[u8]) -> Document<'lib> {
    Document::load_bytes(lib, bytes.to_vec(), None).expect("打开")
}

fn whole(base: &Base<'_>, page: usize) -> BaseCut {
    let preview = base.preview(page, 100).expect("预览");
    BaseCut {
        page,
        crop: [0.0, 0.0, preview.page_width, preview.page_height],
        scale: 1.0,
    }
}

/// 整页当底图做出来的套打文档。
fn overlay_of(lib: &Library, source: Vec<u8>) -> Vec<u8> {
    let base = Base::open(lib, source).expect("打开底图");
    let cut = whole(&base, 0);
    create(lib, &base, &cut).expect("新建")
}

fn open<'lib>(lib: &'lib Library, bytes: &[u8]) -> Session<'lib> {
    Session::from_document(lib, load(lib, bytes))
}

fn barcode() -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Code128,
        content: "MAG123".to_owned(),
        size: 30.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

/// 存出来的套打文件：图层登记齐全；每一页屏幕上看得见底图，打印出来没有（放上去的东西是黑的）。
fn assert_backdrop_hidden_in_print(lib: &Library, bytes: &[u8]) {
    assert!(has_backdrop(bytes), "认得出有底图");
    assert_eq!(register(bytes).expect("能解析"), None, "图层要登记齐全");
    let doc = load(lib, bytes);
    for page in 0..doc.page_count() {
        assert!(
            count(&render(&doc, page, SCREEN, 1.0), is_colored) > 100,
            "第 {page} 页屏幕上看得见底图"
        );
        assert_eq!(
            count(&render(&doc, page, PRINT, 2.0), is_colored),
            0,
            "第 {page} 页打印不出底图"
        );
    }
}

/// `page`（PDFium 页序号）最下面那个对象是锁定的底图。
fn assert_backdrop_at_bottom(session: &mut Session<'_>, page: usize) {
    let objects = session.objects(page).expect("列对象");
    assert!(objects[0].backdrop, "第 {page} 页最下面是底图");
    assert!(objects[1..].iter().all(|object| !object.backdrop));
    assert!(matches!(
        session.delete(&[objects[0].id]),
        Err(EditError::Locked)
    ));
}

// ---- 新建 ----

/// 页面转过、可见区域不从原点开始、取第 2 页：新页面的大小和屏幕画面都是“原页裁一块再放大”，打印出来全白，
/// 原页面的批注不带过来。
#[test]
fn a_rotated_and_cropped_pdf_page_is_cut_out_and_scaled() {
    with_lib(|lib| {
        for rotate in [0, 90, 180, 270] {
            let source = form_pdf(rotate);
            let base = Base::open(lib, source.clone()).expect("打开");
            assert_eq!(base.page_count(), 2);
            let preview = base.preview(1, 600).expect("预览");
            let (width, height) = if rotate % 180 == 0 {
                (200.0_f32, 300.0_f32)
            } else {
                (300.0, 200.0)
            };
            assert_eq!(
                (preview.page_width, preview.page_height),
                (width, height),
                "{rotate}"
            );
            assert_eq!(
                (preview.bitmap.width(), preview.bitmap.height()),
                ((width * 2.0) as u32, (height * 2.0) as u32)
            );
            assert_eq!((preview.page, preview.page_count), (1, 2));
            assert!(!preview.size_guessed);
            assert_eq!(
                count(&preview.bitmap, is_magenta),
                0,
                "{rotate}：预览不画批注"
            );

            let cut = BaseCut {
                page: 1,
                crop: [10.0, 15.0, 170.0, 180.0],
                scale: 1.5,
            };
            let made = create(lib, &base, &cut).expect("新建");
            let doc = load(lib, &made);
            assert_eq!(doc.page_count(), 1);
            assert_eq!(doc.page_size(0).unwrap(), (255.0, 270.0), "{rotate}");

            // 原页按 2 像素/pt 画出来的那一块 = 新页按 4/3 像素/pt 画出来的整页
            let original = render(&load(lib, &source), 1, RenderFlags::NONE, 2.0);
            let new = render(&doc, 0, SCREEN, 2.0 / 1.5);
            assert_eq!((new.width(), new.height()), (340, 360), "{rotate}");
            let (different, ink) = compare_region(&original, (20, 30), &new);
            assert!(ink > 2000, "{rotate}：裁出来的一块里要有内容，只有 {ink}");
            assert!(
                different * 200 < 340 * 360,
                "{rotate}：{different} 个像素不一样"
            );
            assert_eq!(count(&new, is_magenta), 0, "批注不带过来");
            assert_eq!(count(&render(&doc, 0, PRINT, 2.0), is_ink), 0, "打印全白");
            assert!(has_backdrop(&made));
            assert_eq!(register(&made).unwrap(), None, "已经登记好了");
        }
    });
}

/// `dict` 里 `key` 指着的对象，间接引用解开。
fn get(doc: &PdfDocument, dict: &PdfDict, key: &[u8]) -> PdfObject {
    doc.resolve(dict.get(key))
        .unwrap_or_else(|| panic!("没有 /{}", String::from_utf8_lossy(key)))
}

fn dict(doc: &PdfDocument, parent: &PdfDict, key: &[u8]) -> PdfDict {
    get(doc, parent, key).as_dict().expect("字典").clone()
}

fn array(doc: &PdfDocument, parent: &PdfDict, key: &[u8]) -> Vec<PdfObject> {
    match get(doc, parent, key) {
        PdfObject::Array(items) => items,
        other => panic!("应当是数组：{other:?}"),
    }
}

/// 底图的 Form 带 `/OC`，指向屏幕上开、打印时关的组，组登记在文档目录里（PDFium 写出来的文件上查一遍）。
#[test]
fn the_form_carries_the_layer_and_the_catalog_registers_it() {
    with_lib(|lib| {
        let made = overlay_of(lib, plain_form());
        let doc = PdfDocument::load(made).expect("解析");
        let pages = walk_pages(&doc);
        let resources = pages[0]
            .as_ref()
            .expect("页")
            .resources
            .clone()
            .expect("资源");
        let objects = dict(&doc, &resources, b"XObject");
        let [(_, form)] = &objects.iter().collect::<Vec<_>>()[..] else {
            panic!("只有一个 XObject：{objects:?}");
        };
        let form = doc.resolve(Some(form)).expect("Form");
        let form = form.as_dict().expect("字典");
        let Some(&PdfObject::Ref(group, _)) = form.get(b"OC") else {
            panic!("Form 要带 /OC：{form:?}");
        };
        let ocg = doc.object(group).expect("组");
        let ocg = ocg.as_dict().expect("字典");
        let usage = dict(&doc, ocg, b"Usage");
        assert_eq!(
            get(&doc, &dict(&doc, &usage, b"Print"), b"PrintState").as_name(),
            Some(&b"OFF"[..])
        );
        assert_eq!(
            get(&doc, &dict(&doc, &usage, b"View"), b"ViewState").as_name(),
            Some(&b"ON"[..])
        );
        assert_eq!(
            get(&doc, &dict(&doc, ocg, b"MagPDF"), b"Role").as_str(),
            Some(&b"OverlayBackground"[..])
        );

        let catalog = doc.root().expect("目录");
        let properties = dict(&doc, &catalog, b"OCProperties");
        let config = dict(&doc, &properties, b"D");
        let has = |items: &[PdfObject]| {
            items
                .iter()
                .any(|item| matches!(item, PdfObject::Ref(n, _) if *n == group))
        };
        assert!(has(&array(&doc, &properties, b"OCGs")));
        for key in [&b"Order"[..], b"ON", b"Locked"] {
            assert!(has(&array(&doc, &config, key)), "{key:?}");
        }
        let events: Vec<_> = array(&doc, &config, b"AS")
            .iter()
            .map(|rule| {
                let rule = rule.as_dict().expect("规则");
                assert!(has(&array(&doc, rule, b"OCGs")));
                get(&doc, rule, b"Event").as_name().expect("事件").to_vec()
            })
            .collect();
        assert_eq!(events, [b"Print".to_vec(), b"View".to_vec()]);
    });
}

/// 图片按分辨率算页面大小；没写、写的是 72 dpi 时长边按 297 mm 算；JPEG 原样嵌进去。
#[test]
fn jpeg_files_become_pages_at_their_own_size() {
    let quadrants = |x: u32, y: u32| match (x < 300, y < 450) {
        (true, true) => RED,
        (false, true) => GREEN,
        (true, false) => BLUE,
        (false, false) => PAPER,
    };
    with_lib(|lib| {
        let at_300 = jpeg((600, 900), Some(PixelDensity::dpi(300)), quadrants);
        let base = Base::open(lib, at_300.clone()).expect("打开");
        assert_eq!(base.page_count(), 1);
        let preview = base.preview(0, 900).expect("预览");
        assert_eq!((preview.page_width, preview.page_height), (144.0, 216.0));
        assert!(!preview.size_guessed);
        assert_eq!(
            (preview.bitmap.width(), preview.bitmap.height()),
            (600, 900)
        );
        let made = create(lib, &base, &whole(&base, 0)).expect("新建");
        assert!(
            made.windows(at_300.len()).any(|window| window == at_300),
            "JPEG 不重新压缩"
        );
        let doc = load(lib, &made);
        assert_eq!(doc.page_size(0).unwrap(), (144.0, 216.0));
        let screen = render(&doc, 0, SCREEN, 600.0 / 144.0);
        for ((x, y), color) in [
            ((150, 200), RED),
            ((450, 200), GREEN),
            ((150, 700), BLUE),
            ((450, 700), PAPER),
        ] {
            assert!(
                near(rgb(&screen, x, y), color),
                "({x}, {y}) {:?}",
                rgb(&screen, x, y)
            );
        }
        assert_eq!(count(&render(&doc, 0, PRINT, 2.0), is_ink), 0);

        // 没写分辨率、写的是截图和相机的默认值：长边按 297 mm
        for density in [None, Some(PixelDensity::dpi(72))] {
            let image = jpeg((600, 900), density, quadrants);
            let base = Base::open(lib, image).expect("打开");
            let preview = base.preview(0, 100).expect("预览");
            assert!(preview.size_guessed);
            assert!((preview.page_height - 297.0 * 72.0 / 25.4).abs() < 0.01);
            assert!((preview.page_width - preview.page_height * 2.0 / 3.0).abs() < 0.01);
        }

        // JFIF 里没写、EXIF 里写了的也认（单位是厘米：118 点/厘米约 300 dpi）
        let plain = jpeg((600, 900), None, quadrants);
        let exif = with_exif(
            &plain,
            &[(0x011A, 5, 118), (0x011B, 5, 118), (0x0128, 3, 3)],
        );
        let preview = Base::open(lib, exif)
            .expect("打开")
            .preview(0, 100)
            .expect("预览");
        assert!(!preview.size_guessed);
        assert!((preview.page_width - 600.0 * 72.0 / (118.0 * 2.54)).abs() < 0.01);
    });
}

/// EXIF 方向 6（要顺时针转 90° 才是正的）：页面横竖对调，画面转正。
#[test]
fn an_exif_rotated_photo_is_turned_upright() {
    with_lib(|lib| {
        // 存的是 600 × 400：左上红、右上绿、左下蓝、右下白
        let stored = jpeg((600, 400), Some(PixelDensity::dpi(300)), |x, y| {
            match (x < 300, y < 200) {
                (true, true) => RED,
                (false, true) => GREEN,
                (true, false) => BLUE,
                (false, false) => PAPER,
            }
        });
        let base = Base::open(lib, with_exif(&stored, &[(0x0112, 3, 6)])).expect("打开");
        let preview = base.preview(0, 600).expect("预览");
        assert_eq!((preview.page_width, preview.page_height), (96.0, 144.0));
        let made = create(lib, &base, &whole(&base, 0)).expect("新建");
        let doc = load(lib, &made);
        let screen = render(&doc, 0, SCREEN, 400.0 / 96.0);
        assert_eq!((screen.width(), screen.height()), (400, 600));
        for bitmap in [&preview.bitmap, &screen] {
            for ((x, y), color) in [
                ((100, 150), BLUE),
                ((300, 150), RED),
                ((100, 450), PAPER),
                ((300, 450), GREEN),
            ] {
                assert!(
                    near(rgb(bitmap, x, y), color),
                    "({x}, {y}) {:?}",
                    rgb(bitmap, x, y)
                );
            }
        }
        assert_eq!(count(&render(&doc, 0, PRINT, 2.0), is_ink), 0);
    });
}

/// 带透明通道的 PNG：透明处露出白纸，打印全白。
#[test]
fn a_transparent_png_shows_paper_through() {
    with_lib(|lib| {
        let image = png((200, 100), |x, _| {
            if x < 100 {
                [0, 255, 0, 255]
            } else {
                [255, 0, 0, 0]
            }
        });
        let base = Base::open(lib, image).expect("打开");
        let preview = base.preview(0, 200).expect("预览");
        assert!(preview.size_guessed);
        let made = create(lib, &base, &whole(&base, 0)).expect("新建");
        let doc = load(lib, &made);
        let scale = 200.0 / doc.page_size(0).unwrap().0;
        for bitmap in [&preview.bitmap, &render(&doc, 0, SCREEN, scale)] {
            assert!(
                near(rgb(bitmap, 50, 50), GREEN),
                "{:?}",
                rgb(bitmap, 50, 50)
            );
            assert!(
                near(rgb(bitmap, 150, 50), PAPER),
                "{:?}",
                rgb(bitmap, 150, 50)
            );
        }
        assert_eq!(count(&render(&doc, 0, PRINT, 2.0), is_ink), 0);
    });
}

/// 读不了的文件、不合法的页号和裁剪范围、比例、页面大小，报错说清楚。
#[test]
fn bad_files_and_cuts_are_refused() {
    with_lib(|lib| {
        assert!(matches!(
            Base::open(lib, b"hello world".to_vec()),
            Err(OverlayError::Format)
        ));
        let truncated = png((10, 10), |_, _| [0, 0, 0, 255])[..30].to_vec();
        assert!(matches!(
            Base::open(lib, truncated),
            Err(OverlayError::Damaged)
        ));
        assert!(matches!(
            Base::open(lib, b"%PDF-1.7\nnot really".to_vec()),
            Err(OverlayError::Damaged)
        ));
        // 打开密码：O、U 是乱填的，空密码过不去
        let zeros = "0".repeat(64);
        let locked = raw_pdf(
            &[
                "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
                "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>".to_owned(),
                format!("<< /Filter /Standard /V 1 /R 2 /O <{zeros}> /U <{zeros}> /P -4 >>"),
            ],
            "/Encrypt 4 0 R /ID [<00112233445566778899AABBCCDDEEFF> <00112233445566778899AABBCCDDEEFF>]",
        );
        assert!(matches!(
            Base::open(lib, locked),
            Err(OverlayError::Password)
        ));

        let base = Base::open(lib, plain_form()).expect("打开");
        let argument = |result: Result<Vec<u8>, OverlayError>| match result {
            Err(OverlayError::Argument(message)) => message,
            other => panic!("应当报参数错误：{:?}", other.map(|bytes| bytes.len())),
        };
        let cut = |page, crop, scale| BaseCut { page, crop, scale };
        let full = [0.0, 0.0, 200.0, 300.0];
        assert!(argument(create(lib, &base, &cut(1, full, 1.0))).contains("第 2 页"));
        for scale in [0.1, 5.1, f32::NAN] {
            argument(create(lib, &base, &cut(0, full, scale)));
        }
        for crop in [
            [0.0, 0.0, 0.0, 300.0],
            [-1.0, 0.0, 100.0, 100.0],
            [0.0, 0.0, 201.0, 300.0],
            [0.0, f32::INFINITY, 100.0, 100.0],
        ] {
            argument(create(lib, &base, &cut(0, crop, 1.0)));
        }
        // 每边至少 10 mm（28.35 pt）
        argument(create(lib, &base, &cut(0, [0.0, 0.0, 20.0, 100.0], 1.0)));
        assert!(matches!(base.preview(0, 0), Err(OverlayError::Argument(_))));
        assert!(matches!(
            base.preview(0, 4001),
            Err(OverlayError::Argument(_))
        ));
        // 超出 0.5 pt 以内的夹回页面里
        let made = create(lib, &base, &cut(0, [-0.4, -0.4, 200.8, 300.8], 1.0)).expect("夹回来");
        assert_eq!(load(lib, &made).page_size(0).unwrap(), (200.0, 300.0));
    });
}

// ---- 做出来之后 ----

/// 打开做好的文档：底图认得出、锁定、点不中，页面能改、不算扫描页；放上去的东西打印得出来、底图打印不出来；
/// 存盘（完整、增量）后还是这样；没改就增量存什么都不追加。
#[test]
fn the_backdrop_stays_a_hidden_locked_layer_through_saving() {
    with_lib(|lib| {
        let made = overlay_of(lib, plain_form());
        let mut session = open(lib, &made);
        let objects = session.objects(0).unwrap();
        let [backdrop] = &objects[..] else {
            panic!("只有底图：{objects:?}");
        };
        assert!(backdrop.backdrop && !backdrop.pickable);
        assert_eq!(backdrop.kind, ObjectKind::Form);
        // (50, 230) 在红色块上
        assert!(
            session
                .hit_test(0, 50.0, 230.0, HitMode::Top)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            session
                .hit_test(0, 50.0, 230.0, HitMode::All)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(session.check_fidelity(0).unwrap(), None, "页面能改");
        assert_eq!(session.page_kinds(&[0]).unwrap(), [PageKind::Regular]);
        let unchanged = session.save_incremental().unwrap();
        assert_eq!(unchanged.appended, Some(0), "没改不追加");
        assert_eq!(unchanged.bytes.as_slice(), made.as_slice());

        session
            .place_component(0, &barcode(), (20.0, 150.0))
            .unwrap();
        let full = session.save_full().unwrap();
        let incremental = session.save_incremental().unwrap();
        assert!(incremental.bytes.starts_with(&made));
        for saved in [full, incremental] {
            assert_backdrop_hidden_in_print(lib, &saved.bytes);
            let doc = load(lib, &saved.bytes);
            assert!(
                count(&render(&doc, 0, PRINT, 2.0), is_ink) > 500,
                "放上去的条码打印得出来"
            );
            let mut again = open(lib, &saved.bytes);
            assert_backdrop_at_bottom(&mut again, 0);
            let unchanged = again.save_incremental().unwrap();
            assert_eq!(unchanged.appended, Some(0), "重开后没改不追加");
        }
    });
}

/// 改底图的每一种命令都报锁定，文档、版本号、撤销记录都不变；和别的对象一起选的时候，别的对象也不动。
#[test]
fn every_command_that_changes_the_backdrop_is_refused() {
    with_lib(|lib| {
        let mut session = open(lib, &overlay_of(lib, plain_form()));
        let (code, _) = session
            .place_component(0, &barcode(), (20.0, 150.0))
            .unwrap();
        let before = session.objects(0).unwrap();
        let backdrop = before[0].id;
        let version = session.version();
        let history = session.history();
        let right = Matrix {
            a: 1.0,
            b: 0.0,
            c: 0.0,
            d: 1.0,
            e: 10.0,
            f: 0.0,
        };
        let black = Rgba {
            r: 0,
            g: 0,
            b: 0,
            a: 255,
        };
        fn refused<T: std::fmt::Debug>(what: &str, result: Result<T, EditError>) {
            assert!(
                matches!(result, Err(EditError::Locked)),
                "{what}：{result:?}"
            );
        }
        refused("移动", session.transform(&[backdrop], right));
        refused("一起移动", session.transform(&[code, backdrop], right));
        refused("改色", session.set_fill(&[backdrop], black));
        refused(
            "改色（保留透明度）",
            session.set_fill_rgb(&[backdrop], 1, 2, 3),
        );
        refused("删除", session.delete(&[backdrop]));
        refused("一起删除", session.delete(&[code, backdrop]));
        refused("删整组骑缝章", session.delete_with_seam_group(&[backdrop]));
        for op in [
            ZOrder::Forward,
            ZOrder::Backward,
            ZOrder::Front,
            ZOrder::Back,
            ZOrder::Index(1),
        ] {
            refused("调层级", session.reorder(&[backdrop], op));
            refused("一起调层级", session.reorder(&[code, backdrop], op));
        }
        refused("不透明度", session.set_image_opacity(&[backdrop], 0.5));
        refused("改字", session.set_text(backdrop, "x"));
        refused(
            "改整行字",
            session.set_text_scoped(backdrop, "x", TextScope::Line),
        );
        refused("改字号", session.set_text_font(backdrop, None, Some(12.0)));
        refused("改组件", session.update_component(backdrop, &barcode()));
        refused("拆开", session.explode_form(backdrop));
        assert_eq!(session.version(), version);
        assert_eq!(session.history(), history);
        assert_eq!(session.objects(0).unwrap(), before);
    });
}

fn ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .map(|object| object.id)
        .collect()
}

/// 在套打文档上直接画两个黑方块（一次生成，写在同一段内容流里，调层级写得下来；一个个置入的组件各在
/// 各的内容流里，跨流调层级是现有的限制）。
fn with_two_squares(lib: &Library, made: &[u8]) -> Vec<u8> {
    let doc = load(lib, made);
    {
        let page = doc.page(0).unwrap();
        for x in [20.0, 100.0] {
            let square = PageObject::new_path(x, 120.0).unwrap();
            square.line_to(x + 40.0, 120.0).unwrap();
            square.line_to(x + 40.0, 160.0).unwrap();
            square.line_to(x, 160.0).unwrap();
            square.close_path().unwrap();
            square
                .set_fill_color(Rgba {
                    r: 0,
                    g: 0,
                    b: 0,
                    a: 255,
                })
                .unwrap();
            square.set_path_fill(true, false).unwrap();
            let index = page.object_count();
            page.insert_object_at(square, index).unwrap();
        }
        page.generate_content().unwrap();
    }
    doc.save_to_vec(SaveFlags::NO_INCREMENTAL).unwrap()
}

/// 别的对象置底、下移、指定位置，最低只到底图上面。
#[test]
fn other_objects_stop_above_the_backdrop() {
    with_lib(|lib| {
        let made = overlay_of(lib, plain_form());
        let mut session = open(lib, &with_two_squares(lib, &made));
        let [backdrop, a, b] = ids(&mut session)[..] else {
            panic!("底图和两个方块");
        };
        assert!(session.objects(0).unwrap()[0].backdrop);

        session.reorder(&[b], ZOrder::Back).unwrap();
        assert_eq!(ids(&mut session), [backdrop, b, a]);
        let version = session.version();
        session.reorder(&[b], ZOrder::Backward).unwrap();
        session.reorder(&[b], ZOrder::Index(0)).unwrap();
        assert_eq!(session.version(), version, "已经到底了");
        session.reorder(&[a], ZOrder::Index(0)).unwrap();
        assert_eq!(ids(&mut session), [backdrop, a, b]);
        session.reorder(&[a, b], ZOrder::Back).unwrap();
        assert_eq!(ids(&mut session), [backdrop, a, b]);
        session.undo().unwrap();
        assert_eq!(ids(&mut session), [backdrop, b, a]);
    });
}

/// 撤销、重做、旋转、裁剪页面、提取页面、插进别的文档、删掉再撤销之后，底图还是锁定的底图，打印不出来。
#[test]
fn page_edits_undo_and_copies_keep_the_backdrop_hidden() {
    with_lib(|lib| {
        let mut session = open(lib, &overlay_of(lib, plain_form()));
        let (code, _) = session
            .place_component(0, &barcode(), (20.0, 150.0))
            .unwrap();
        session.undo().unwrap();
        session.redo().unwrap();
        let changed = ComponentSpec {
            content: "MAG456".to_owned(),
            ..barcode()
        };
        session.update_component(code, &changed).unwrap();
        session.rotate_pages(&[0], 1).unwrap();
        session
            .crop_pages(
                &[0],
                Some(Rect {
                    left: 10.0,
                    bottom: 10.0,
                    right: 190.0,
                    top: 290.0,
                }),
            )
            .unwrap();
        assert_backdrop_at_bottom(&mut session, 0);
        let saved = session.save_full().unwrap();
        assert_backdrop_hidden_in_print(lib, &saved.bytes);

        let extracted = session.extract_pages(&[0]).unwrap();
        assert_backdrop_hidden_in_print(lib, &extracted);
        assert_backdrop_at_bottom(&mut open(lib, &extracted), 0);

        let mut other = Session::create(lib).unwrap();
        other.add_blank_page(100.0, 100.0).unwrap();
        other
            .insert_document_pages(1, Arc::new(saved.bytes.to_vec()), None)
            .unwrap();
        let inserted = other.pages()[1];
        assert_backdrop_at_bottom(&mut other, inserted);
        let combined = other.save_full().unwrap();
        assert!(has_backdrop(&combined.bytes));
        assert_eq!(register(&combined.bytes).unwrap(), None);
        let doc = load(lib, &combined.bytes);
        assert!(count(&render(&doc, 1, SCREEN, 1.0), is_colored) > 100);
        assert_eq!(count(&render(&doc, 1, PRINT, 2.0), is_colored), 0);

        // 删掉底图那一页：存出来的文件里就没有底图了
        other.delete_pages(&[inserted]).unwrap();
        let without = other.save_full().unwrap();
        assert!(!has_backdrop(&without.bytes));
        other.undo().unwrap();
        assert_backdrop_at_bottom(&mut other, inserted);
    });
}

fn images(bytes: &[u8]) -> usize {
    let doc = PdfDocument::load(bytes.to_vec()).expect("解析");
    doc.live_entries()
        .into_iter()
        .filter(|&(number, _, _)| {
            doc.object(number).is_some_and(|object| {
                object
                    .as_dict()
                    .and_then(|dict| dict.get(b"Subtype"))
                    .and_then(PdfObject::as_name)
                    == Some(&b"Image"[..])
            })
        })
        .count()
}

/// 批量生成：每一张最下面都是锁定的底图，打印不出来；底图的图像整份结果里只存一份（每批一份）。
#[test]
fn batches_keep_a_locked_backdrop_under_every_label() {
    with_lib(|lib| {
        let image = png((200, 100), |x, _| {
            if x < 100 {
                [255, 0, 0, 255]
            } else {
                [0, 0, 255, 128]
            }
        });
        let mut session = open(lib, &overlay_of(lib, image));
        let serial = ComponentSpec {
            kind: ComponentKind::Serial,
            content: "NO. {n}".to_owned(),
            size: 24.0,
            extra: [("pad".to_owned(), OwnedValue::Number(3.0))].into(),
            ..barcode()
        };
        session.place_component(0, &serial, (40.0, 100.0)).unwrap();
        // 不随序号变的组件进固定内容
        session
            .place_component(0, &barcode(), (40.0, 200.0))
            .unwrap();
        let template = session.save_full().unwrap().bytes.to_vec();
        let generated = batch::generate(
            lib,
            template.clone(),
            SerialBatch {
                total: 3,
                start: 1,
                step: 1,
            },
            |_, _| true,
        )
        .unwrap();
        assert_eq!(generated.pages, 3);
        assert_backdrop_hidden_in_print(lib, &generated.bytes);
        assert_eq!(images(&generated.bytes), images(&template), "底图只存一份");
        let mut result = open(lib, &generated.bytes);
        for page in 0..3 {
            assert_backdrop_at_bottom(&mut result, page);
            let objects = result.objects(page).unwrap();
            let [_, fixed, label] = &objects[..] else {
                panic!("底图、固定内容、序号：{objects:?}");
            };
            assert!(fixed.component.is_none() && fixed.kind == ObjectKind::Form);
            assert_eq!(
                label.component.as_ref().map(|spec| spec.kind),
                Some(ComponentKind::Serial)
            );
            let doc = result.document();
            assert!(
                count(&render(doc, page, PRINT, 2.0), is_ink) > 500,
                "固定内容和序号打印得出来"
            );
        }
    });
}

/// 按表格批量生成走同一套：每一张最下面照样是锁定的底图，打印不出来。
#[test]
fn table_batches_keep_the_backdrop_too() {
    with_lib(|lib| {
        let mut session = open(lib, &overlay_of(lib, plain_form()));
        let text = ComponentSpec {
            kind: ComponentKind::Text,
            content: "BOX {箱号}".to_owned(),
            size: 24.0,
            ..barcode()
        };
        session.place_component(0, &text, (40.0, 100.0)).unwrap();
        let template = session.save_full().unwrap().bytes.to_vec();
        let row = |number: u32, value: &str| BatchTableDataRow {
            row: number,
            first: u64::from(number),
            copies: 1,
            total: 2,
            values: [("箱号".to_owned(), value.to_owned())].into(),
        };
        let data = BatchTableData {
            start: 1,
            step: 1,
            rows: vec![row(2, "CT001"), row(3, "CT002")],
        };
        let generated = batch::generate_table(lib, template, &data, |_, _| true).unwrap();
        assert_eq!(generated.pages, 2);
        assert_backdrop_hidden_in_print(lib, &generated.bytes);
        let mut result = open(lib, &generated.bytes);
        for page in 0..2 {
            assert_backdrop_at_bottom(&mut result, page);
        }
    });
}

/// 拆分：每一块打印出来都没有底图。
#[test]
fn split_pages_keep_the_backdrop_hidden() {
    with_lib(|lib| {
        let made = overlay_of(lib, plain_form());
        let grid = Grid {
            cols: 1,
            rows: 2,
            margins: Margins {
                top: 0.0,
                right: 0.0,
                bottom: 0.0,
                left: 0.0,
            },
            label: None,
        };
        let parts = split::split(lib, made, grid, |_, _| true).unwrap();
        assert_eq!(parts.pages, 2);
        assert_backdrop_hidden_in_print(lib, &parts.bytes);
    });
}
