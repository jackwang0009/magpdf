//! 打印和屏幕上的表单域：画进打印副本、缺的外观按值生成、“仅表单域内容”只剩域里的东西；屏幕上照 `/F` 叠一层；
//! 打开着的文档不动。

use magpdf_ipc::messages::PrintAnnotations;
use pdfium_sys::{
    Bitmap, Document, Library, ObjectKind, PageSurface, PixelRect, Rect, RenderFlags,
    RenderOptions, draw_over, render_rect,
};

use super::{flatten, needs_copy};
use crate::edit::Session;

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

fn assemble(objects: &[String]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

/// 200×200 的一页：内容是左上的红方块。域：有外观的黑块；没有外观流的文本域（值 HELLO）；没有“打印”标志的、
/// 隐藏的各一个（都有黑色外观）。批注：打印的蓝方框（没有外观流）、不打印的方框。`extra` 写进表单字典，
/// `text_appearance` 写进文本域，`more` 是另外的对象（从 13 号起）。
fn form(extra: &str, text_appearance: &str, more: &[String]) -> Vec<u8> {
    let mut objects = form_objects(extra, text_appearance);
    objects.extend_from_slice(more);
    assemble(&objects)
}

/// [`form`] 的 12 个对象。
fn form_objects(extra: &str, text_appearance: &str) -> Vec<String> {
    let widget = |rect: &str, flags: u32, name: &str| {
        format!(
            "<< /Type /Annot /Subtype /Widget /FT /Btn /T ({name}) /Rect [{rect}] /F {flags} /V /Yes /AS /Yes /AP << /N << /Yes 9 0 R >> >> >>"
        )
    };
    vec![
        format!("<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 10 0 R >> >> {extra} >> >>"),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R /Annots [5 0 R 6 0 R 7 0 R 8 0 R 11 0 R 12 0 R] >>".to_owned(),
        stream("", "1 0 0 rg 10 150 30 30 re f"),
        widget("50 150 80 180", 4, "a"),
        format!("<< /Type /Annot /Subtype /Widget /FT /Tx /T (b) /Rect [10 90 190 120] /F 4 /V (HELLO) /DA (/Helv 18 Tf 0 g) {text_appearance} >>"),
        widget("90 150 120 180", 0, "c"),
        widget("130 150 160 180", 6, "d"),
        stream("/Type /XObject /Subtype /Form /BBox [0 0 30 30]", "0 g 0 0 30 30 re f"),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".to_owned(),
        "<< /Type /Annot /Subtype /Square /Rect [10 10 50 50] /F 4 /C [0 0 1] /IC [0 0 1] >>".to_owned(),
        "<< /Type /Annot /Subtype /Square /Rect [60 10 100 50] /F 0 /C [0 0 1] /IC [0 0 1] >>".to_owned(),
    ]
}

/// 存出来的字节里尾部字典以前的部分（尾部的 `/ID` 每次存都不一样）。
fn body(bytes: &[u8]) -> &[u8] {
    let at = bytes
        .windows(7)
        .rposition(|window| window == b"trailer")
        .unwrap_or(bytes.len());
    &bytes[..at]
}

/// 按打印画一页（不带 `FPDF_ANNOT`：画进内容里的才看得到）。
fn printed(document: &Document<'_>) -> Bitmap {
    document
        .load_page(0)
        .unwrap()
        .render(RenderOptions {
            scale: 1.0,
            flags: RenderFlags::PRINTING,
            background: 0xFFFF_FFFF,
        })
        .unwrap()
}

/// `[左, 下, 右, 上]`（PDF 用户空间）里不是白色的像素有多少。
fn marked(bitmap: &Bitmap, [left, bottom, right, top]: [u32; 4]) -> usize {
    (200 - top..200 - bottom)
        .flat_map(|y| (left..right).map(move |x| (x, y)))
        .filter(|&(x, y)| bitmap.pixel(x, y)[..3] != [255, 255, 255])
        .count()
}

const RED: [u32; 4] = [10, 150, 40, 180];
const BOX: [u32; 4] = [50, 150, 80, 180];
const TEXT: [u32; 4] = [10, 90, 190, 120];
const NO_PRINT: [u32; 4] = [90, 150, 120, 180];
const HIDDEN: [u32; 4] = [130, 150, 160, 180];
const SQUARE: [u32; 4] = [10, 10, 50, 50];
const NO_PRINT_SQUARE: [u32; 4] = [60, 10, 100, 50];

/// 按打印机要的那样做一份，返回画出来的样子和那份副本。
fn print_copy<'lib>(
    lib: &'lib Library,
    session: &Session<'_>,
    annotations: PrintAnnotations,
) -> Option<(Bitmap, Document<'lib>)> {
    let bytes = session.extract_pages_for_print(&[0]).unwrap();
    let copy = Document::load_bytes(lib, bytes, None).unwrap();
    let flattened = flatten(&copy, annotations).unwrap()?;
    let document = Document::load_bytes(lib, flattened, None).unwrap();
    Some((printed(&document), document))
}

#[test]
fn form_fields_are_drawn_into_the_printed_copy() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let document = Document::load_bytes(&lib, form("", "", &[]), None).unwrap();
    let session = Session::from_document(&lib, document);
    let before = session.save_full().unwrap().bytes.to_vec();
    assert!(print_copy(&lib, &session, PrintAnnotations::DocOnly).is_none());

    let (page, copy) = print_copy(&lib, &session, PrintAnnotations::DocAndAnnots).unwrap();
    for shown in [RED, BOX, TEXT, SQUARE] {
        assert!(
            marked(&page, shown) > 50,
            "{shown:?}: {}",
            marked(&page, shown)
        );
    }
    for left_out in [NO_PRINT, HIDDEN, NO_PRINT_SQUARE] {
        assert_eq!(marked(&page, left_out), 0, "{left_out:?}");
    }
    // 页面原来的对象还是第一个，序号不变
    let first = copy.load_page(0).unwrap();
    assert_eq!(first.object(0).unwrap().kind(), ObjectKind::Path);
    assert!(first.annotations().is_empty());

    let (page, _) = print_copy(&lib, &session, PrintAnnotations::FormsOnly).unwrap();
    for shown in [BOX, TEXT] {
        assert!(marked(&page, shown) > 50, "{shown:?}");
    }
    for left_out in [RED, NO_PRINT, HIDDEN, SQUARE, NO_PRINT_SQUARE] {
        assert_eq!(marked(&page, left_out), 0, "{left_out:?}");
    }

    // 打开着的文档一点没动
    assert_eq!(session.version(), 0);
    let after = session.save_full().unwrap().bytes.to_vec();
    assert_eq!(body(&after), body(&before));
    let live = session.document().load_page(0).unwrap();
    assert!(!live.annotations()[1].has_appearance);
}

#[test]
fn need_appearances_redraws_stale_fields_for_printing() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    // 外观是空的，值是 HELLO：要求重画时按值画
    let empty = stream("/Type /XObject /Subtype /Form /BBox [0 0 180 30]", "");
    let bytes = form("/NeedAppearances true", "/AP << /N 13 0 R >>", &[empty]);
    let document = Document::load_bytes(&lib, bytes, None).unwrap();
    let session = Session::from_document(&lib, document);
    let (page, _) = print_copy(&lib, &session, PrintAnnotations::FormsOnly).unwrap();
    assert!(marked(&page, TEXT) > 50, "{}", marked(&page, TEXT));
}

#[test]
fn a_page_without_form_fields_needs_no_copy() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let plain = assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Annots [4 0 R] >>"
            .to_owned(),
        "<< /Type /Annot /Subtype /Square /Rect [10 10 50 50] /F 4 /C [0 0 1] >>".to_owned(),
    ]);
    let document = Document::load_bytes(&lib, plain, None).unwrap();
    let page = document.load_page(0).unwrap();
    assert!(!needs_copy(&page, PrintAnnotations::DocAndAnnots));
    assert!(needs_copy(&page, PrintAnnotations::FormsOnly));
    drop(page);
    assert_eq!(
        flatten(&document, PrintAnnotations::DocAndAnnots).unwrap(),
        None
    );
}

/// 照画布那样画第一页：页面内容（不带批注），上面叠表单域层。
fn on_screen(lib: &Library, session: &Session<'_>) -> Bitmap {
    let page = session.document().load_page(0).unwrap();
    let surface = PageSurface::new(&page, 1.0);
    let rect = PixelRect {
        x: 0,
        y: 0,
        width: surface.width,
        height: surface.height,
    };
    let mut bitmap = render_rect(&page, surface, rect, RenderFlags::NONE, 0xFFFF_FFFF).unwrap();
    if let Some(bytes) = session.screen_forms(0).unwrap() {
        let layer = Document::load_bytes(lib, bytes, None).unwrap();
        let overlay = layer.load_page(0).unwrap();
        // 层里只有表单域画上去的东西
        assert!(overlay.annotations().is_empty());
        draw_over(&mut bitmap, &overlay, surface, (0, 0), RenderFlags::NONE).unwrap();
    }
    bitmap
}

fn open<'lib>(lib: &'lib Library, bytes: Vec<u8>) -> Session<'lib> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

#[test]
fn screen_layers_show_the_fields_a_viewer_shows_and_leave_the_document_alone() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let session = open(&lib, form("", "", &[]));
    let before = session.save_full().unwrap().bytes.to_vec();

    let screen = on_screen(&lib, &session);
    // 页面内容照画，域画在上面：没有“打印”标志的（c）屏幕上照样看得到，隐藏的（d）看不到；别的批注画布本来就不画
    for shown in [RED, BOX, TEXT, NO_PRINT] {
        assert!(marked(&screen, shown) > 50, "{shown:?}");
    }
    for left_out in [HIDDEN, SQUARE, NO_PRINT_SQUARE] {
        assert_eq!(marked(&screen, left_out), 0, "{left_out:?}");
    }
    // 和打出来的一个位置、一个样子
    let (printed, _) = print_copy(&lib, &session, PrintAnnotations::DocAndAnnots).unwrap();
    for [left, bottom, right, top] in [BOX, TEXT] {
        for y in 200 - top..200 - bottom {
            for x in left..right {
                assert_eq!(screen.pixel(x, y), printed.pixel(x, y), "({x}, {y})");
            }
        }
    }

    assert_eq!(session.version(), 0);
    let after = session.save_full().unwrap().bytes.to_vec();
    assert_eq!(body(&after), body(&before));
    let live = session.document().load_page(0).unwrap();
    assert!(!live.annotations()[1].has_appearance);
}

#[test]
fn screen_layers_leave_out_no_view_fields_and_redraw_stale_ones_when_asked() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let mut objects = form_objects("", "");
    // c：打印、但屏幕上不显示
    objects[6] = objects[6].replace("/F 0 ", "/F 36 ");
    let screen = on_screen(&lib, &open(&lib, assemble(&objects)));
    assert_eq!(marked(&screen, NO_PRINT), 0);
    assert!(marked(&screen, BOX) > 50);

    // 外观是空的、值是 HELLO：要求重画时按值画
    let empty = stream("/Type /XObject /Subtype /Form /BBox [0 0 180 30]", "");
    let bytes = form("/NeedAppearances true", "/AP << /N 13 0 R >>", &[empty]);
    let screen = on_screen(&lib, &open(&lib, bytes));
    assert!(marked(&screen, TEXT) > 50);

    // 只有别的批注、没有批注的页：不用叠
    let mut objects = form_objects("", "");
    objects[2] = objects[2].replace("5 0 R 6 0 R 7 0 R 8 0 R ", "");
    assert_eq!(
        open(&lib, assemble(&objects)).screen_forms(0).unwrap(),
        None
    );
    objects[2] = objects[2].replace("/Annots [11 0 R 12 0 R]", "");
    assert_eq!(
        open(&lib, assemble(&objects)).screen_forms(0).unwrap(),
        None
    );
}

/// 200×200 的页顺时针转 90° 以后，`[左, 下, 右, 上]` 这一块在图上的位置（同样的写法）。
fn turned([left, bottom, right, top]: [u32; 4]) -> [u32; 4] {
    [bottom, 200 - right, top, 200 - left]
}

#[test]
fn screen_layers_follow_rotation_and_cropping() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let mut session = open(&lib, form("", "", &[]));
    let upright = on_screen(&lib, &session);

    session.rotate_pages(&[0], 1).unwrap();
    let rotated = on_screen(&lib, &session);
    for region in [BOX, TEXT, NO_PRINT] {
        let (was, now) = (marked(&upright, region), marked(&rotated, turned(region)));
        assert!(now.abs_diff(was) * 10 <= was, "{region:?}: {was} → {now}");
    }
    assert_eq!(marked(&rotated, turned(HIDDEN)), 0);
    session.undo().unwrap();

    session
        .crop_pages(
            &[0],
            Some(Rect {
                left: 20.0,
                bottom: 40.0,
                right: 200.0,
                top: 200.0,
            }),
        )
        .unwrap();
    let cropped = on_screen(&lib, &session);
    assert_eq!((cropped.width(), cropped.height()), (180, 160));
    for y in 0..160 {
        for x in 0..180 {
            assert_eq!(cropped.pixel(x, y), upright.pixel(x + 20, y), "({x}, {y})");
        }
    }
}
