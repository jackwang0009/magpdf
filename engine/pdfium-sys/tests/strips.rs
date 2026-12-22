//! 分条渲染（[`render_rect_in_strips`]，导出图片用）：各条拼起来和一次画完逐像素一样，和瓦片用的渲染对得上。
//! 同一进程只能有一个 Library，所以用互斥锁把用到 PDFium 的测试串行化。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fmt::Write as _;
use std::sync::Mutex;

use pdfium_sys::{
    Bitmap, Document, Library, Page, PageSurface, PixelRect, RenderFlags, render_rect,
    render_rect_in_strips,
};

static SERIAL: Mutex<()> = Mutex::new(());

const WHITE: u32 = 0xFFFF_FFFF;
const CLEAR: u32 = 0x0000_0000;

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// `objects[i]` 是第 `i + 1` 号对象，1 号是文档目录。
fn pdf(objects: &[String]) -> Vec<u8> {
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
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    out
}

/// 8 × 8 的灰度棋盘图。
fn checkerboard() -> String {
    let pixels: String = (0..64)
        .map(|i| if (i / 8 + i) % 2 == 0 { "20 " } else { "d0 " })
        .collect();
    stream(
        "/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray \
         /BitsPerComponent 8 /Filter /ASCIIHexDecode",
        &pixels,
    )
}

/// 铺满整页的字（各种字号，有斜的）和两条贯穿整页的斜线。
fn text_lines(width: f32, height: f32) -> String {
    let mut content = String::new();
    let sizes = [6.0, 9.0, 12.0, 16.0, 24.0, 40.0];
    let mut y = 8.0;
    let mut line = 0;
    while y < height - 6.0 {
        let size = sizes[line % sizes.len()];
        writeln!(
            content,
            "BT /F {size} Tf 0 g {} {y} Td (Hgjpqy MagPDF 0123456789 ABCxyz) Tj ET",
            3.3 + (line % 7) as f32 * 11.1
        )
        .unwrap();
        y += size * 0.83 + 1.37;
        line += 1;
    }
    writeln!(
        content,
        "BT /F 14 Tf 0.866 0.5 -0.5 0.866 20.3 30.7 Tm (rotated text rotated text rotated) Tj ET"
    )
    .unwrap();
    writeln!(
        content,
        "0.3 w 0 0 1 RG 1.7 2.3 m {width} {height} l S 1.1 w 1 0 0 RG {width} 3.1 m 5.9 {height} l S"
    )
    .unwrap();
    content
}

/// 一页：可见区域是 `[10 20 10+width 20+height]`，转 `rotate` 度显示。`content` 按可见区域的左下角写。
/// 资源里有字体 `F`，`resources` 是另外的资源，`annots` 是页面字典里的注释项，`more` 是另外的对象（从 7 号起，
/// 6 号是棋盘图）。
fn page_pdf(
    width: f32,
    height: f32,
    rotate: u32,
    content: &str,
    resources: &str,
    annots: &str,
    more: &[String],
) -> Vec<u8> {
    let shifted = format!("q 1 0 0 1 10 20 cm\n{content}\nQ");
    let page = format!(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {} {}] /CropBox [10 20 {} {}] /Rotate {rotate} \
         /Contents 4 0 R {annots} /Resources << /Font << /F 5 0 R >> {resources} >> >>",
        width + 20.0,
        height + 40.0,
        width + 10.0,
        height + 20.0,
    );
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        page,
        stream("", &shifted),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
        checkerboard(),
    ];
    objects.extend_from_slice(more);
    pdf(&objects)
}

/// 只有字、路径和正放（含转 90°）的图片：怎么分条都应该一样。
fn plain_pdf(width: f32, height: f32, rotate: u32) -> Vec<u8> {
    let mut content = text_lines(width, height);
    writeln!(
        content,
        "0.7 w 0 0.5 0 RG 20 {h2} m 60 {h} 140 1 200 {h2} c S 0.9 0.1 0.2 rg 150 200 m 220 280 80 330 40 240 c f",
        h = height - 3.0,
        h2 = height / 2.0,
    )
    .unwrap();
    writeln!(content, "q 77.7 0 0 133.3 170.2 40.6 cm /Im Do Q").unwrap();
    writeln!(content, "q 0 201.3 -97.9 0 130 90 cm /Im Do Q").unwrap();
    page_pdf(
        width,
        height,
        rotate,
        &content,
        "/XObject << /Im 6 0 R >>",
        "",
        &[],
    )
}

/// 斜图、透明组、正片叠底、渐变和注释上下错开放着（在页面上各高约 60 pt、相隔 40 pt 以上），后面铺着字。
fn buffered_pdf(rotate: u32) -> Vec<u8> {
    let (width, height) = (300.0, 540.0);
    let mut content = text_lines(width, height);
    // 斜图
    writeln!(content, "q 40 22 -22 40 90 20 cm /Im Do Q").unwrap();
    // 透明组
    writeln!(content, "q /Faint gs /Fm Do Q").unwrap();
    // 正片叠底的色块
    writeln!(
        content,
        "q /Mul gs 1 1 0 rg 30 220 m 200 235 l 120 280 l h f Q"
    )
    .unwrap();
    // 渐变
    writeln!(content, "q 40 320 180 60 re W n /Sh sh Q").unwrap();
    let group = "BT /F 16 Tf 0.6 0 0.6 rg 100.4 130.3 Td (grouped Ggyjpq) Tj ET\n\
                 BT /F 16 Tf 100.4 150.7 Td (grouped Ggyjpq) Tj ET\n\
                 0.5 w 0 0 0 RG 110 122 m 180 170 l S";
    let stamp = "0.2 0.3 0.9 rg 2 2 m 58 20 l 30 58 l h f";
    page_pdf(
        width,
        height,
        rotate,
        &content,
        "/XObject << /Im 6 0 R /Fm 7 0 R >> \
         /ExtGState << /Faint << /ca 0.7 >> /Mul << /BM /Multiply >> >> \
         /Shading << /Sh 8 0 R >>",
        "/Annots [9 0 R]",
        &[
            stream(
                &format!(
                    "/Type /XObject /Subtype /Form /BBox [0 0 {width} {height}] \
                     /Group << /S /Transparency >> /Resources << /Font << /F 5 0 R >> >>"
                ),
                group,
            ),
            "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [40 320 220 380] \
             /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0.9 0] /C1 [0 0.2 1] /N 1 >> >>"
                .to_owned(),
            "<< /Type /Annot /Subtype /Stamp /F 4 /Rect [150 440 210 500] /AP << /N 10 0 R >> >>"
                .to_owned(),
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 60 60] /Matrix [0.9 0.3 -0.3 0.9 0 0] \
                 /Group << /S /Transparency >>",
                stamp,
            ),
        ],
    )
}

fn surface_at(page: &Page<'_>, dpi: f32) -> PageSurface {
    PageSurface::of_size(page.width(), page.height(), dpi / 72.0)
}

fn whole(surface: PageSurface) -> PixelRect {
    PixelRect {
        x: 0,
        y: 0,
        width: surface.width,
        height: surface.height,
    }
}

/// 整页、带透明底的整页和页面中间的一块。
fn cases(surface: PageSurface) -> [(PixelRect, u32); 3] {
    let cropped = PixelRect {
        x: 13,
        y: 27,
        width: surface.width * 2 / 3,
        height: surface.height * 3 / 4,
    };
    [
        (whole(surface), WHITE),
        (whole(surface), CLEAR),
        (cropped, CLEAR),
    ]
}

/// 两张图差在哪儿：第一个不一样的像素在哪、两边各是什么，一共几个不一样；一样时返回 `None`。
fn difference(strips: &Bitmap, one: &Bitmap) -> Option<String> {
    assert_eq!(
        (strips.width(), strips.height()),
        (one.width(), one.height())
    );
    let mut different = (0..one.height())
        .flat_map(|y| (0..one.width()).map(move |x| (x, y)))
        .filter(|&(x, y)| strips.pixel(x, y) != one.pixel(x, y));
    let (x, y) = different.next()?;
    Some(format!(
        "({x}, {y}) 分条画是 {:?}，一次画完是 {:?}，一共 {} 个像素不一样",
        strips.pixel(x, y),
        one.pixel(x, y),
        different.count() + 1
    ))
}

/// 按给定的几种“一条几行”去画 `rect`，都和一次画完比；有差别的记进 `failures`。
fn compare_strips(
    page: &Page<'_>,
    surface: PageSurface,
    (rect, background): (PixelRect, u32),
    rows: &[u32],
    what: &str,
    failures: &mut Vec<String>,
) {
    let flags = RenderFlags::ANNOT;
    let one = render_rect_in_strips(page, surface, rect, flags, background, u32::MAX).unwrap();
    assert!(
        one.bgra()
            .as_chunks::<4>()
            .0
            .iter()
            .any(|pixel| *pixel != background.to_le_bytes()),
        "画出来了东西"
    );
    for &rows in rows {
        let limit = rect.width * rows;
        let strips = render_rect_in_strips(page, surface, rect, flags, background, limit).unwrap();
        if let Some(diff) = difference(&strips, &one) {
            failures.push(format!(
                "{what}，{rect:?}，底色 {background:08x}，一条 {rows} 行：{diff}"
            ));
        }
    }
}

#[test]
fn text_paths_and_upright_images_are_identical_however_they_are_cut() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let mut failures = Vec::new();
    for rotate in [0, 90] {
        let doc = Document::load_bytes(&lib, plain_pdf(280.3, 372.7, rotate), None).unwrap();
        let page = doc.page(0).unwrap();
        for dpi in [72.0, 150.0, 217.0] {
            let surface = surface_at(&page, dpi);
            for case in cases(surface) {
                // 一条几行：交界的地方落在不同的位置
                compare_strips(
                    &page,
                    surface,
                    case,
                    &[3, 7, 40, 200, 600],
                    &format!("/Rotate {rotate}，{dpi} dpi"),
                    &mut failures,
                );
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// 斜图、透明组、正片叠底、渐变、注释要经过 PDFium 的临时缓冲区，分条时绕开它们。
#[test]
fn strips_go_around_things_drawn_through_temporary_buffers() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let mut failures = Vec::new();
    for rotate in [0, 180] {
        let doc = Document::load_bytes(&lib, buffered_pdf(rotate), None).unwrap();
        let page = doc.page(0).unwrap();
        let surface = surface_at(&page, 144.0);
        for case in cases(surface) {
            // 每样东西高约 130 像素，一条（连上下多画的）200 行以上都能整样放下
            compare_strips(
                &page,
                surface,
                case,
                &[200, 250, 333, 500],
                &format!("/Rotate {rotate}"),
                &mut failures,
            );
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// 和瓦片走的 [`render_rect`] 取同一块：只在边缘抗锯齿上有一点出入，页面的位置、方向、可见区域都一样。
#[test]
fn strips_land_where_tiles_put_the_page() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    for rotate in [0, 90, 180, 270] {
        let doc = Document::load_bytes(&lib, plain_pdf(280.3, 372.7, rotate), None).unwrap();
        let page = doc.page(0).unwrap();
        let surface = surface_at(&page, 144.0);
        let rect = PixelRect {
            x: 31,
            y: 57,
            width: surface.width - 80,
            height: surface.height - 90,
        };
        let limit = rect.width * 50;
        let strips =
            render_rect_in_strips(&page, surface, rect, RenderFlags::ANNOT, WHITE, limit).unwrap();
        let tiles = render_rect(&page, surface, rect, RenderFlags::ANNOT, WHITE).unwrap();
        let mut far = 0;
        for y in 0..rect.height {
            for x in 0..rect.width {
                let (a, b) = (strips.pixel(x, y), tiles.pixel(x, y));
                if a.iter().zip(b).any(|(&a, b)| a.abs_diff(b) > 8) {
                    far += 1;
                }
            }
        }
        let total = (rect.width * rect.height) as usize;
        assert!(
            far * 200 <= total,
            "/Rotate {rotate}：{far} / {total} 个像素差得多"
        );
    }
}

/// 页面宽高不是整数时，图的最后一行、最后一列也是页面上的内容（没有被截掉半个像素、挪了位置）。
#[test]
fn a_page_of_fractional_size_fills_the_whole_image() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(
        &lib,
        pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100.6 200.4] /Contents 4 0 R >>"
                .to_owned(),
            stream("", "0 g 0 0 100.6 200.4 re f"),
        ]),
        None,
    )
    .unwrap();
    let page = doc.page(0).unwrap();
    let surface = surface_at(&page, 720.0);
    assert_eq!((surface.width, surface.height), (1006, 2004));
    let image = render_rect_in_strips(
        &page,
        surface,
        whole(surface),
        RenderFlags::NONE,
        WHITE,
        1006 * 300,
    )
    .unwrap();
    let black = |x, y| image.pixel(x, y) == [0, 0, 0, 255];
    assert!((0..surface.width).all(|x| black(x, 0) && black(x, surface.height - 1)));
    assert!((0..surface.height).all(|y| black(0, y) && black(surface.width - 1, y)));
}
