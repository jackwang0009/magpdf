//! 颜色面板、吸管、按色彩空间改颜色的测试。

use std::path::PathBuf;
use std::sync::Arc;

use magpdf_content::map::ops::{OpDiff, compare_pages};
use magpdf_content::map::{PageMap, map_page};
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::rewrite::reachable_objects;
use magpdf_ipc::messages::{LineDash, ShapeKind};
use pdfium_sys::{Bitmap, Library, Matrix, RenderOptions};

use super::*;
use crate::edit::repaint::{ColorKey, key_of, key_of_dye, same_color};
use crate::edit::{PathStyle, ShapeSpec};

/// 界面上没有隐藏的对象。
const NONE: BTreeSet<ObjectId> = BTreeSet::new();

// ---- 造文件 ----

fn with_session(bytes: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, bytes, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

/// 对象依次编号 1、2……，第一个是目录。
fn build_pdf(all: &[Vec<u8>]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in all.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n", index + 1).into_bytes());
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", all.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            all.len() + 1
        )
        .into_bytes(),
    );
    out
}

fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut object = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    object.extend_from_slice(data);
    object.extend_from_slice(b"\nendstream");
    object
}

fn text(object: &str) -> Vec<u8> {
    object.as_bytes().to_vec()
}

/// 页面对象：`size` 是页面宽高，`contents` 是内容流的引用。
fn page_object(size: &str, contents: &str, resources: &str, extra: &str) -> Vec<u8> {
    text(&format!(
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {size}] /Contents {contents} \
         /Resources << {resources} >> {extra} >>"
    ))
}

/// 单页文件：3 号是页面，4 号是内容流，`objects` 从 5 号起。
fn one_page(
    size: &str,
    resources: &str,
    extra: &str,
    content: &str,
    objects: &[Vec<u8>],
) -> Vec<u8> {
    let mut all = vec![
        text("<< /Type /Catalog /Pages 2 0 R >>"),
        text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
        page_object(size, "4 0 R", resources, extra),
        stream("", content.as_bytes()),
    ];
    all.extend_from_slice(objects);
    build_pdf(&all)
}

fn corpus(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/corpus/synthetic")
        .join(name);
    std::fs::read(path).unwrap()
}

/// 专色的浓度换算：0 是纸白，1 是红。
const TINT: &str = "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.9 0.8 0] /N 1 >>";

/// 测试文件库里红绿原色对调的 ICC 特性文件：按它转换，(0 1 0) 画出来是红的。
fn swapped_icc() -> Vec<u8> {
    let pdf = PdfDocument::load(corpus("color-iccbased-embedded.pdf")).unwrap();
    (1..=pdf.max_object_number())
        .filter_map(|number| pdf.object(number))
        .find_map(|object| match object {
            PdfObject::Stream(stream) if stream.dict.get(b"Alternate").is_some() => {
                Some(pdf.decode_stream(&stream))
            }
            _ => None,
        })
        .unwrap()
}

/// 两页 200×200：第 1 页一个红色方块；第 2 页一个专色方块、一个红绿对调的 ICC 方块。
fn two_pages() -> Vec<u8> {
    build_pdf(&[
        text("<< /Type /Catalog /Pages 2 0 R >>"),
        text("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>"),
        page_object("200 200", "5 0 R", "", ""),
        page_object(
            "200 200",
            "6 0 R",
            "/ColorSpace << /CS0 7 0 R /CS1 9 0 R >>",
            "",
        ),
        stream("", b"1 0 0 rg 20 20 60 60 re f"),
        stream(
            "",
            b"/CS0 cs 0.6 scn 20 20 60 60 re f /CS1 cs 1 0 0 scn 100 20 60 60 re f",
        ),
        text("[/Separation /PANTONE#20185 /DeviceCMYK 8 0 R]"),
        text(TINT),
        text("[/ICCBased 10 0 R]"),
        stream("/N 3", &swapped_icc()),
    ])
}

// ---- 读结果 ----

fn ids(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    session
        .objects(page)
        .unwrap()
        .iter()
        .map(|o| o.id)
        .collect()
}

fn render(session: &mut Session<'_>, page: usize) -> Bitmap {
    session
        .page(page)
        .unwrap()
        .render(RenderOptions::dpi(72.0))
        .unwrap()
}

fn reopened(lib: &Library, bytes: &Arc<Vec<u8>>, page: usize) -> Bitmap {
    let doc = Document::load_shared(lib, Arc::clone(bytes), None).unwrap();
    doc.page(page)
        .unwrap()
        .render(RenderOptions::dpi(72.0))
        .unwrap()
}

/// 72 dpi 的画面上显示坐标 `(x, y)` 处的颜色（RGB）。
fn rgb_at(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = bitmap.pixel(x, y);
    [r, g, b]
}

fn near_rgb(a: [u8; 3], b: [u8; 3], tolerance: u8) -> bool {
    a.iter().zip(b).all(|(&a, b)| a.abs_diff(b) <= tolerance)
}

fn near(a: &[f32], b: &[f32]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(a, b)| (a - b).abs() < 2e-3)
}

fn saved(session: &Session<'_>) -> Arc<Vec<u8>> {
    session.save_full().unwrap().bytes
}

fn parse(bytes: &Arc<Vec<u8>>, page: usize) -> (PdfDocument, PageMap) {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).unwrap();
    let info = walk_pages(&pdf).into_iter().nth(page).flatten().unwrap();
    let map = map_page(&pdf, &info);
    assert!(map.blocked.is_none(), "{:?}", map.blocked);
    (pdf, map)
}

/// 各个对象画出来的 [填充色, 描边色]。
fn keys(bytes: &Arc<Vec<u8>>, page: usize) -> Vec<[Option<ColorKey>; 2]> {
    let (pdf, map) = parse(bytes, page);
    map.objects
        .iter()
        .map(|object| {
            let (fill, stroke) = object.painted_colors();
            [fill, stroke].map(|color| color.map(|color| key_of(&pdf, color)))
        })
        .collect()
}

fn assert_keys(got: &[[Option<ColorKey>; 2]], want: &[[Option<ColorKey>; 2]]) {
    assert_eq!(got.len(), want.len());
    for (z, (got, want)) in got.iter().zip(want).enumerate() {
        for side in 0..2 {
            assert!(
                same_color(want[side].as_ref(), got[side].as_ref()),
                "第 {z} 个对象的颜色变了：{:?} → {:?}",
                want[side],
                got[side]
            );
        }
    }
}

/// 存出来的第 `page` 页第 `z` 个对象画的颜色就是 `color`（颜色空间按内容比）。
fn assert_painted(
    session: &Session<'_>,
    bytes: &Arc<Vec<u8>>,
    page: usize,
    z: usize,
    stroke: bool,
    color: &Color,
) {
    let (pdf, map) = parse(bytes, page);
    let object = &map.objects[z];
    let paint = if stroke {
        &object.stroke_color
    } else {
        &object.fill_color
    };
    let want = key_of_dye(&session.colors.dye(color).unwrap());
    assert!(
        same_color(Some(&want), Some(&key_of(&pdf, paint))),
        "{paint:?} 不是 {color:?}"
    );
}

fn assert_same_page(got: &PageMap, want: &PageMap) {
    assert_eq!(compare_pages(want, got), Some(OpDiff::default()));
}

/// 这一页色板上第一个 `kind` 类的颜色。
fn named(session: &mut Session<'_>, page: usize, kind: NamedSpaceKind) -> Swatch {
    session
        .page_colors(page)
        .unwrap()
        .into_iter()
        .map(|used| used.swatch)
        .find(|swatch| swatch.named.as_ref().is_some_and(|n| n.kind == kind))
        .unwrap()
}

fn colour(space: ColorSpace, components: &[f32]) -> Color {
    Color {
        space,
        components: components.to_vec(),
        id: None,
    }
}

fn cmyk(c: f32, m: f32, y: f32, k: f32) -> Color {
    colour(ColorSpace::Cmyk, &[c, m, y, k])
}

fn gray(g: f32) -> Color {
    colour(ColorSpace::Gray, &[g])
}

/// 同一个颜色空间的另一组分量。
fn tinted(swatch: &Swatch, components: &[f32]) -> Color {
    Color {
        components: components.to_vec(),
        ..swatch.color.clone()
    }
}

/// 和协议一样：RGB 换成 8 位，别的照给。
fn paint_of(color: &Color) -> Paint {
    if color.space == ColorSpace::Rgb {
        let byte = |i: usize| (color.components[i] * 255.0).round() as u8;
        Paint::Rgb([byte(0), byte(1), byte(2)])
    } else {
        Paint::Other(color.clone())
    }
}

fn refused(result: Result<impl std::fmt::Debug>) {
    match result {
        Err(EditError::Argument(_)) => {}
        other => panic!("应当按参数不合法拒绝：{other:?}"),
    }
}

// ---- 改颜色 ----

#[test]
fn a_red_path_can_become_cmyk_grey_spot_or_icc_and_back_bit_for_bit() {
    with_session(two_pages(), |lib, session| {
        let spot = named(session, 1, NamedSpaceKind::Separation);
        let icc = named(session, 1, NamedSpaceKind::Icc);
        assert_eq!(spot.named.as_ref().unwrap().colorants, ["PANTONE 185"]);
        assert_eq!(spot.color.components, [0.6]);
        assert_eq!(icc.color.components, [1.0, 0.0, 0.0]);
        let red = ids(session, 0)[0];
        let original = saved(session);
        let original_map = parse(&original, 0).1;
        let original_keys = keys(&original, 0);
        let before = render(session, 0);
        let targets = [
            cmyk(0.1, 0.8, 0.9, 0.05),
            gray(0.4),
            tinted(&spot, &[0.35]),
            tinted(&icc, &[0.0, 1.0, 0.0]),
        ];
        for color in targets {
            let shown = session.show_color(&color).unwrap();
            session
                .set_fill_paint(&[red], Paint::Other(color.clone()))
                .unwrap();
            let changed = render(session, 0);
            assert!(
                near_rgb(rgb_at(&changed, 50, 150), shown, 1),
                "{color:?} 画出来是 {:?}，应当是 {shown:?}",
                rgb_at(&changed, 50, 150)
            );
            // 存盘重开：色彩空间、分量、画面都对
            let bytes = saved(session);
            assert_painted(session, &bytes, 0, 0, false, &color);
            let again = rgb_at(&reopened(lib, &bytes, 0), 50, 150);
            assert!(near_rgb(again, shown, 1), "{color:?} {again:?} {shown:?}");
            // 面板读回来是同一个颜色、同一个编号
            let read = session.object_colors(&[red]).unwrap().remove(0);
            let read = read.fill.unwrap();
            assert_eq!((read.color.space, read.color.id), (color.space, color.id));
            assert!(near(&read.color.components, &color.components), "{read:?}");
            assert!(near_rgb(read.rgb, shown, 1), "{read:?} {shown:?}");

            session.undo().unwrap();
            assert!(render(session, 0) == before, "{color:?} 撤销之后画面变了");
            let undone = saved(session);
            assert_same_page(&parse(&undone, 0).1, &original_map);
            assert_keys(&keys(&undone, 0), &original_keys);
            session.redo().unwrap();
            assert!(render(session, 0) == changed, "{color:?} 重做之后画面变了");
            assert_painted(session, &saved(session), 0, 0, false, &color);
            session.undo().unwrap();
        }
        // 红绿对调的特性文件确实用上了
        let shown = session.show_color(&tinted(&icc, &[0.0, 1.0, 0.0])).unwrap();
        assert!(shown[0] > 200 && shown[1] < 80, "{shown:?}");
    });
}

/// 一页四个描边加填充的方块：专色填充、CMYK 描边、图案填充、专色描边。
fn two_sided() -> Vec<u8> {
    let content = "q /CS0 cs 0.6 scn 1 0 0 RG 4 w 10 10 40 40 re B Q \
                   q 0 0 0 1 K 1 0 0 rg 4 w 60 10 40 40 re B Q \
                   q /Pattern cs /P0 scn 1 0 0 RG 4 w 110 10 40 40 re B Q \
                   q /CS0 CS 1 SCN 1 0 0 rg 4 w 160 10 30 40 re B Q";
    one_page(
        "200 200",
        "/ColorSpace << /CS0 5 0 R >> /Pattern << /P0 7 0 R >>",
        "",
        content,
        &[
            text("[/Separation /PANTONE#20185 /DeviceCMYK 6 0 R]"),
            text(TINT),
            stream(
                "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 4 4] \
                 /XStep 4 /YStep 4 /Resources << >>",
                b"0 0 1 rg 0 0 2 2 re f",
            ),
        ],
    )
}

#[test]
fn changing_one_side_keeps_the_other_whatever_it_is() {
    with_session(two_sided(), |_, session| {
        let spot = named(session, 0, NamedSpaceKind::Separation);
        let all = ids(session, 0);
        let original = keys(&saved(session), 0);
        let magenta = cmyk(0.0, 1.0, 0.0, 0.0);
        let stroke = |color: &Color| PathStyle::Stroke(Paint::Other(color.clone()));
        session.set_path_style(&all[..1], stroke(&magenta)).unwrap();
        session
            .set_fill_paint(&all[1..2], Paint::Other(gray(0.5)))
            .unwrap();
        session
            .set_path_style(&all[2..3], stroke(&tinted(&spot, &[0.5])))
            .unwrap();
        session
            .set_fill_paint(&all[3..4], Paint::Other(magenta.clone()))
            .unwrap();
        let after = saved(session);
        let got = keys(&after, 0);
        assert_painted(session, &after, 0, 0, true, &magenta);
        assert_painted(session, &after, 0, 1, false, &gray(0.5));
        assert_painted(session, &after, 0, 2, true, &tinted(&spot, &[0.5]));
        assert_painted(session, &after, 0, 3, false, &magenta);
        // 没改的那一样原样
        for (z, side) in [(0, 0), (1, 1), (2, 0), (3, 1)] {
            assert!(
                same_color(original[z][side].as_ref(), got[z][side].as_ref()),
                "{z} {side}：{:?}",
                got[z][side]
            );
        }
        // 四个一起改描边：各自的填充不动
        session.set_path_style(&all, stroke(&spot.color)).unwrap();
        let both = saved(session);
        let changed = keys(&both, 0);
        for z in 0..4 {
            assert!(
                same_color(got[z][0].as_ref(), changed[z][0].as_ref()),
                "{z}"
            );
            assert_painted(session, &both, 0, z, true, &spot.color);
        }
        assert_eq!(session.history().entries.len(), 5);
        for _ in 0..5 {
            session.undo().unwrap();
        }
        assert_keys(&keys(&saved(session), 0), &original);
    });
}

/// 第 1 个是红方块，第 2 个是 CMYK 的字，第 3 个是灰色的字。
fn path_and_text() -> Vec<u8> {
    let content = "1 0 0 rg 20 20 60 60 re f \
                   BT /F1 24 Tf 0 0 0 1 k 20 120 Td (CMYK) Tj ET \
                   BT /F1 24 Tf 0.3 g 20 160 Td (Grey) Tj ET";
    one_page(
        "200 200",
        "/Font << /F1 5 0 R >>",
        "",
        content,
        &[text(
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        )],
    )
}

#[test]
fn a_mixed_selection_gives_paths_the_colour_space_and_text_the_seen_rgb_in_one_step() {
    with_session(path_and_text(), |_, session| {
        let all = ids(session, 0);
        let original = saved(session);
        let original_keys = keys(&original, 0);
        let before = render(session, 0);
        let color = cmyk(1.0, 0.0, 0.0, 0.0);
        let shown = session.show_color(&color).unwrap();
        session
            .set_fill_paint(&all, Paint::Other(color.clone()))
            .unwrap();
        assert_eq!(session.history().entries.len(), 1);
        let bytes = saved(session);
        assert_painted(session, &bytes, 0, 0, false, &color);
        for &id in &all[1..] {
            let fill = session.style(id).unwrap().fill.unwrap();
            assert_eq!([fill.r, fill.g, fill.b], shown);
        }
        for colors in &session.object_colors(&all).unwrap()[1..] {
            assert_eq!(colors.fill.as_ref().unwrap().color.space, ColorSpace::Rgb);
        }
        // 撤销：文字原来的 CMYK、灰色也原样回来
        session.undo().unwrap();
        assert!(render(session, 0) == before);
        assert_keys(&keys(&saved(session), 0), &original_keys);
        session.redo().unwrap();
        assert_painted(session, &saved(session), 0, 0, false, &color);
        session.undo().unwrap();
        // 只给文字改 RGB，撤销也换得回原来的色彩空间
        session.set_fill_rgb(&all[1..], 200, 10, 20).unwrap();
        session.undo().unwrap();
        assert_keys(&keys(&saved(session), 0), &original_keys);
    });
}

/// 90° 旋转、两条内容流：第 2 个对象在第二条里，套着三角形剪切、带 `/OC`、半透明。`direct` 时图形状态
/// 字典直接写在资源里。
fn tricky(direct: bool) -> Vec<u8> {
    let state = if direct { "<< /ca 0.5 >>" } else { "7 0 R" };
    build_pdf(&[
        text(
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] \
             /D << /Order [6 0 R] >> >> >>",
        ),
        text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
        page_object(
            "200 300",
            "[4 0 R 5 0 R]",
            &format!("/ExtGState << /GS0 {state} >> /Properties << /MC0 6 0 R >>"),
            "/Rotate 90",
        ),
        stream("", b"0 0 1 rg 10 10 20 20 re f"),
        stream(
            "",
            b"q 40 40 m 160 40 l 100 200 l h W n /GS0 gs /OC /MC0 BDC 1 0 0 rg 50 50 80 60 re f EMC Q",
        ),
        text("<< /Type /OCG /Name (layer) >>"),
        text("<< /Type /ExtGState /ca 0.5 >>"),
    ])
}

/// 第 `z` 个对象写在第几条内容流里。
fn stream_of(bytes: &Arc<Vec<u8>>, z: usize) -> Option<usize> {
    let (_, map) = parse(bytes, 0);
    map.content.segment_of(map.objects[z].op.end - 1)
}

#[test]
fn colours_keep_the_stream_clip_mark_and_direct_graphics_state_on_a_turned_page() {
    for direct in [true, false] {
        keeps_everything_on_a_turned_page(direct);
    }
}

fn keeps_everything_on_a_turned_page(direct: bool) {
    with_session(tricky(direct), |lib, session| {
        let all = ids(session, 0);
        assert_eq!(all.len(), 2);
        let original = saved(session);
        let original_keys = keys(&original, 0);
        let before = render(session, 0);
        let color = cmyk(0.6, 0.2, 0.0, 0.1);
        let shown = session.show_color(&color).unwrap();
        session
            .set_fill_paint(&all[1..], Paint::Other(color.clone()))
            .unwrap();
        let changed = render(session, 0);
        // 用户空间的 (90, 80) 在转 90° 的页面上显示在 (80, 90)；半透明叠在白纸上
        let want = shown.map(|c| (u16::from(c) + 255).div_ceil(2) as u8);
        assert!(
            near_rgb(rgb_at(&changed, 80, 90), want, 3),
            "{:?} 应当是 {want:?}",
            rgb_at(&changed, 80, 90)
        );
        let bytes = saved(session);
        assert!(reopened(lib, &bytes, 0) == changed);
        assert_painted(session, &bytes, 0, 1, false, &color);
        for z in [0, 1] {
            assert_eq!(stream_of(&bytes, z), Some(z), "{z}");
        }
        {
            let doc = Document::load_shared(lib, Arc::clone(&bytes), None).unwrap();
            let page = doc.page(0).unwrap();
            let object = page.object(1).unwrap();
            assert!(object.has_mark("OC"));
            assert_eq!(object.clip_path_count(), 1);
        }
        assert_eq!(session.style(all[1]).unwrap().opacity, Some(0.5));
        for _ in 0..2 {
            session.undo().unwrap();
            assert!(render(session, 0) == before);
            assert_keys(&keys(&saved(session), 0), &original_keys);
            session.redo().unwrap();
            assert!(render(session, 0) == changed);
        }
        // 改不透明度时 CMYK 写回去
        session.set_opacity(&all[1..], 0.3).unwrap();
        assert_painted(session, &saved(session), 0, 1, false, &color);
        assert_eq!(session.style(all[1]).unwrap().opacity, Some(0.3));
        session.undo().unwrap();
        session.undo().unwrap();
        assert!(render(session, 0) == before);
        // 两条内容流里的一起改：各回各的流
        session
            .set_fill_paint(&all, Paint::Other(color.clone()))
            .unwrap();
        let both = saved(session);
        for z in [0, 1] {
            assert_painted(session, &both, 0, z, false, &color);
            assert_eq!(stream_of(&both, z), Some(z), "{z}");
        }
        session.undo().unwrap();
        assert!(render(session, 0) == before);
        assert_keys(&keys(&saved(session), 0), &original_keys);
    });
}

/// 两页各有一个一样的专色（对象号、资源名不一样）；第 2 页另有一个红方块。
fn twin_spots() -> Vec<u8> {
    build_pdf(&[
        text("<< /Type /Catalog /Pages 2 0 R >>"),
        text("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>"),
        page_object("200 200", "9 0 R", "/ColorSpace << /CS0 5 0 R >>", ""),
        page_object("200 200", "10 0 R", "/ColorSpace << /Other 7 0 R >>", ""),
        text("[/Separation /PANTONE#20185 /DeviceCMYK 6 0 R]"),
        text(TINT),
        text("[/Separation /PANTONE#20185 /DeviceCMYK 8 0 R]"),
        text(TINT),
        stream("", b"/CS0 cs 1 scn 20 20 60 60 re f"),
        stream(
            "",
            b"/Other cs 0.5 scn 20 20 60 60 re f 1 0 0 rg 100 100 50 50 re f",
        ),
    ])
}

#[test]
fn the_same_spot_has_one_id_that_outlives_the_objects_using_it() {
    with_session(twin_spots(), |lib, session| {
        let first = named(session, 0, NamedSpaceKind::Separation);
        let second = named(session, 1, NamedSpaceKind::Separation);
        assert_eq!(first.color.id, second.color.id);
        let gone = [ids(session, 0)[0], ids(session, 1)[0]];
        session.delete(&gone).unwrap();
        assert!(session.page_colors(0).unwrap().is_empty());
        let spot = tinted(&first, &[0.8]);
        session.show_color(&spot).unwrap();
        let red = ids(session, 1)[0];
        session
            .set_fill_paint(&[red], Paint::Other(spot.clone()))
            .unwrap();
        let bytes = saved(session);
        assert_painted(session, &bytes, 1, 0, false, &spot);
        // 重开以后还是专色，名字没变
        let doc = Document::load_shared(lib, Arc::clone(&bytes), None).unwrap();
        let mut again = Session::from_document(lib, doc);
        let colors = again.page_colors(1).unwrap();
        assert_eq!(colors.len(), 1);
        let named = colors[0].swatch.named.as_ref().unwrap();
        assert_eq!(named.colorants, ["PANTONE 185"]);
        assert!(near(&colors[0].swatch.color.components, &[0.8]));
        // 别处不认识的编号、个数不对、超出范围、多给编号都拒绝
        let id = first.color.id.unwrap();
        for bad in [
            Color {
                id: Some(id + 100),
                ..spot.clone()
            },
            Color {
                id: None,
                ..spot.clone()
            },
            tinted(&first, &[0.5, 0.5]),
            tinted(&first, &[1.5]),
            tinted(&first, &[f32::NAN]),
            colour(ColorSpace::Cmyk, &[0.0, 0.0, 0.0]),
            Color {
                id: Some(id),
                ..cmyk(0.0, 0.0, 0.0, 1.0)
            },
            gray(-0.1),
        ] {
            refused(session.show_color(&bad));
            refused(session.set_fill_paint(&[red], Paint::Other(bad)));
        }
        assert_eq!(session.history().entries.len(), 2);
    });
}

/// 浓度换算是 16 KB 采样函数的专色（伪随机字节，压不小）。
fn big_spot() -> Vec<u8> {
    let mut state = 0x9E37_79B9u32;
    let samples: Vec<u8> = (0..16 * 1024)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state >> 24) as u8
        })
        .collect();
    one_page(
        "200 200",
        "/ColorSpace << /CS0 5 0 R >>",
        "",
        "/CS0 cs 1 scn 20 20 60 60 re f 1 0 0 rg 100 100 50 50 re f",
        &[
            text("[/Separation /Big /DeviceCMYK 6 0 R]"),
            stream(
                "/FunctionType 0 /Domain [0 1] /Range [0 1 0 1 0 1 0 1] /Size [4096] \
                 /BitsPerSample 8",
                &samples,
            ),
        ],
    )
}

/// 存出来的文件里引用得到几份采样函数。
fn sampled_functions(bytes: &Arc<Vec<u8>>) -> usize {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).unwrap();
    reachable_objects(&pdf)
        .into_iter()
        .filter(|&number| {
            pdf.object(number).is_some_and(|object| {
                object.as_dict().and_then(|d| d.get(b"FunctionType")) == Some(&PdfObject::Int(0))
            })
        })
        .count()
}

#[test]
fn changing_a_spot_over_and_over_does_not_pile_up_definitions() {
    with_session(big_spot(), |_, session| {
        let spot = named(session, 0, NamedSpaceKind::Separation);
        let red = ids(session, 0)[1];
        let tint = |value: f32| Paint::Other(tinted(&spot, &[value]));
        session.set_fill_paint(&[red], tint(0.5)).unwrap();
        let once = saved(session);
        let first = session.save_incremental().unwrap();
        session.mark_saved(&first);
        for i in 0..20 {
            let value = if i % 2 == 0 { 1.0 } else { 0.5 };
            session.set_fill_paint(&[red], tint(value)).unwrap();
        }
        let full = saved(session);
        assert!(once.len() > 16 * 1024, "样本的定义要够大：{}", once.len());
        assert_eq!(sampled_functions(&once), 1);
        assert_eq!(sampled_functions(&full), 1);
        assert!(
            full.len() < once.len() + 4096,
            "{} → {}",
            once.len(),
            full.len()
        );
        let second = session.save_incremental().unwrap();
        assert!(
            second.bytes.len() < first.bytes.len() + 8192,
            "追加了 {}",
            second.bytes.len() - first.bytes.len()
        );
        assert_eq!(sampled_functions(&second.bytes), 1);
        println!(
            "专色改 20 次：另存 {} → {} 字节，增量追加 {} 字节",
            once.len(),
            full.len(),
            second.bytes.len() - first.bytes.len()
        );
    });
}

// ---- 画形状、缩放 ----

#[test]
fn shapes_can_be_drawn_in_cmyk_and_spot_and_keep_them_when_scaled() {
    with_session(two_pages(), |_, session| {
        let spot = named(session, 1, NamedSpaceKind::Separation);
        let before = saved(session);
        let fill = cmyk(0.2, 0.0, 0.8, 0.0);
        let spec = ShapeSpec {
            kind: ShapeKind::Rect,
            from: (100.0, 20.0),
            to: (180.0, 60.0),
            radius: 0.0,
            fill: Some(Paint::Other(fill.clone())),
            stroke: Some(Paint::Other(spot.color.clone())),
            line_width: 4.0,
            dash: LineDash::Solid,
            opacity: 1.0,
        };
        let (id, _) = session.insert_shape(0, &spec).unwrap();
        assert_eq!(session.history().entries[0].label, "画矩形");
        let drawn = saved(session);
        assert_painted(session, &drawn, 0, 1, false, &fill);
        assert_painted(session, &drawn, 0, 1, true, &spot.color);
        assert_eq!(session.style(id).unwrap().line_width, Some(4.0));
        let picture = render(session, 0);
        session.undo().unwrap();
        assert_keys(&keys(&saved(session), 0), &keys(&before, 0));
        session.redo().unwrap();
        assert!(render(session, 0) == picture);

        // 放大两倍：重新生成，线宽不变，颜色照原样
        session
            .transform(
                &[id],
                Matrix {
                    a: 2.0,
                    b: 0.0,
                    c: 0.0,
                    d: 2.0,
                    e: -100.0,
                    f: -20.0,
                },
            )
            .unwrap();
        let scaled = saved(session);
        assert_painted(session, &scaled, 0, 1, false, &fill);
        assert_painted(session, &scaled, 0, 1, true, &spot.color);
        assert_eq!(session.style(id).unwrap().line_width, Some(4.0));
        let (page, z) = session.locate(id).unwrap();
        let matrix = session
            .doc
            .keep_page(page)
            .unwrap()
            .object(z)
            .unwrap()
            .matrix()
            .unwrap();
        assert_eq!(matrix, Matrix::IDENTITY);
        session.undo().unwrap();
        assert!(render(session, 0) == picture);
    });
}

/// 两页共用一条内容流：保真校验不过，原有的对象不能改，新画的可以。
#[test]
fn overlay_only_pages_take_colour_spaces_on_new_shapes_only() {
    let page = page_object("200 200", "5 0 R", "", "");
    let bytes = build_pdf(&[
        text("<< /Type /Catalog /Pages 2 0 R >>"),
        text("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>"),
        page.clone(),
        page,
        stream("", b"0 0 1 rg 10 10 50 50 re f"),
    ]);
    with_session(bytes, |_, session| {
        let original = ids(session, 0)[0];
        let spec = ShapeSpec {
            kind: ShapeKind::Ellipse,
            from: (80.0, 20.0),
            to: (120.0, 60.0),
            radius: 0.0,
            fill: Some(Paint::Rgb([220, 30, 30])),
            stroke: None,
            line_width: 1.0,
            dash: LineDash::Solid,
            opacity: 1.0,
        };
        let (shape, _) = session.insert_shape(0, &spec).unwrap();
        assert!(session.check_fidelity(0).unwrap().is_some());
        let color = cmyk(0.0, 0.3, 1.0, 0.0);
        session
            .set_fill_paint(&[shape], Paint::Other(color.clone()))
            .unwrap();
        assert!(matches!(
            session.set_fill_paint(&[original], Paint::Other(color.clone())),
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
        let read = session.object_colors(&[shape]).unwrap().remove(0);
        assert_eq!(read.fill.unwrap().color.space, ColorSpace::Cmyk);
        session.undo().unwrap();
        session.redo().unwrap();
        let read = session.object_colors(&[shape]).unwrap().remove(0);
        assert_eq!(read.fill.unwrap().color.space, ColorSpace::Cmyk);
    });
}

// ---- 色板 ----

#[test]
fn every_colour_in_the_samples_can_be_shown_and_put_back_on_a_path() {
    for name in [
        "color-devicegray.pdf",
        "color-devicecmyk.pdf",
        "color-devicergb.pdf",
        "color-separation.pdf",
        "color-devicen.pdf",
        "color-iccbased-embedded.pdf",
        "color-iccbased-fallback.pdf",
        "color-indexed.pdf",
        "color-lab.pdf",
        "color-calrgb-calgray.pdf",
        "freight-bl-composite.pdf",
    ] {
        with_session(corpus(name), |_, session| {
            let colors = session.page_colors(0).unwrap();
            assert!(!colors.is_empty(), "{name}");
            assert!(
                colors.windows(2).all(|w| w[0].count >= w[1].count),
                "{name}: {colors:?}"
            );
            let path = session
                .objects(0)
                .unwrap()
                .into_iter()
                .find(|o| o.kind == ObjectKind::Path && o.component.is_none())
                .unwrap()
                .id;
            for used in &colors {
                let swatch = &used.swatch;
                let shown = session.show_color(&swatch.color).unwrap();
                assert!(
                    near_rgb(shown, swatch.rgb, 1),
                    "{name}: {swatch:?} 看起来是 {shown:?}"
                );
                session
                    .set_fill_paint(&[path], paint_of(&swatch.color))
                    .unwrap_or_else(|e| panic!("{name}: {swatch:?}：{e}"));
                let read = session.object_colors(&[path]).unwrap().remove(0);
                let read = read.fill.unwrap();
                assert_eq!(
                    (read.color.space, read.color.id),
                    (swatch.color.space, swatch.color.id),
                    "{name}: {swatch:?} → {read:?}"
                );
                assert!(
                    near(&read.color.components, &swatch.color.components),
                    "{name}: {swatch:?} → {read:?}"
                );
                session.undo().unwrap();
            }
        });
    }
}

/// 内容组里用的颜色也收：内容组自己的资源按名字盖住页面的，没有资源的沿用页面的。
#[test]
fn colours_inside_content_groups_are_collected() {
    let form = |resources: &str, content: &[u8]| {
        stream(
            &format!("/Type /XObject /Subtype /Form /BBox [0 0 200 200] {resources}"),
            content,
        )
    };
    let bytes = one_page(
        "200 200",
        "/ColorSpace << /CS0 5 0 R >> /XObject << /Own 8 0 R /Inherit 9 0 R >>",
        "",
        "/Own Do /Inherit Do 0 0 1 RG 100 100 20 20 re S",
        &[
            text("[/Separation /PANTONE#20185 /DeviceCMYK 6 0 R]"),
            text(TINT),
            text("[/Separation /PANTONE#20300 /DeviceCMYK 6 0 R]"),
            form(
                "/Resources << /ColorSpace << /CS0 7 0 R >> >>",
                b"/CS0 cs 1 scn 0 0 10 10 re f",
            ),
            form("", b"/CS0 cs 0.5 scn 20 20 10 10 re f"),
        ],
    );
    with_session(bytes, |_, session| {
        let colors: Vec<(Vec<String>, Vec<f32>)> = session
            .page_colors(0)
            .unwrap()
            .into_iter()
            .map(|used| {
                let colorants = used.swatch.named.map(|n| n.colorants).unwrap_or_default();
                (colorants, used.swatch.color.components)
            })
            .collect();
        assert!(
            colors.contains(&(vec!["PANTONE 300".to_owned()], vec![1.0])),
            "{colors:?}"
        );
        assert!(
            colors.contains(&(vec!["PANTONE 185".to_owned()], vec![0.5])),
            "{colors:?}"
        );
        assert_eq!(colors.len(), 3, "{colors:?}");
    });
}

#[test]
fn spots_are_named_and_tints_of_one_spot_share_an_id() {
    with_session(corpus("color-separation.pdf"), |_, session| {
        let colors = session.page_colors(0).unwrap();
        let spots: Vec<(&str, Option<u32>, &[f32])> = colors
            .iter()
            .filter_map(|used| {
                let named = used.swatch.named.as_ref()?;
                Some((
                    named.colorants[0].as_str(),
                    used.swatch.color.id,
                    used.swatch.color.components.as_slice(),
                ))
            })
            .collect();
        let orange: Vec<_> = spots.iter().filter(|s| s.0 == "SampleOrange").collect();
        assert_eq!(orange.len(), 3, "{spots:?}");
        assert!(orange.iter().all(|s| s.1 == orange[0].1), "{spots:?}");
        assert!(spots.iter().any(|s| s.0 == "All"), "{spots:?}");
        // 缓存的结果和重新算的一样
        assert_eq!(session.page_colors(0).unwrap(), colors);
    });
}

// ---- 吸管 ----

/// 从下到上：CMYK 黑方块、它上面关掉图层里的同色小方块、专色方块（压住黑的一角）、红描边方块、半透明
/// 蓝方块、图片、灰底、品红的字（`HH`，灰底在第一个 H 的两竖之间）。
fn eyedropper() -> Vec<u8> {
    let content = "0 0 0 1 k 20 20 60 60 re f \
                   /OC /MC0 BDC 25 25 10 10 re f EMC \
                   /CS0 cs 1 scn 50 50 60 60 re f \
                   1 0 0 RG 6 w 130 20 50 50 re S \
                   q /GSa gs 0 0 1 rg 20 130 60 60 re f Q \
                   q 40 0 0 40 130 130 cm /Im0 Do Q \
                   0.5 g 40 225 20 12 re f \
                   BT /F1 80 Tf 0 1 0 0 k 20 220 Td (HH) Tj ET";
    let pixels = [10u8, 200, 90].repeat(4);
    build_pdf(&[
        text(
            "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [10 0 R] \
             /D << /OFF [10 0 R] >> >> >>",
        ),
        text("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
        page_object(
            "200 300",
            "4 0 R",
            "/Font << /F1 5 0 R >> /ColorSpace << /CS0 6 0 R >> /ExtGState << /GSa 8 0 R >> \
             /XObject << /Im0 9 0 R >> /Properties << /MC0 10 0 R >>",
            "",
        ),
        stream("", content.as_bytes()),
        text("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
        text("[/Separation /PANTONE#20185 /DeviceCMYK 7 0 R]"),
        text(TINT),
        text("<< /Type /ExtGState /ca 0.5 >>"),
        stream(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8",
            &pixels,
        ),
        text("<< /Type /OCG /Name (off) >>"),
    ])
}

#[test]
fn the_eyedropper_takes_the_original_colour_where_it_can_and_the_seen_one_elsewhere() {
    with_session(eyedropper(), |_, session| {
        let all = ids(session, 0);
        assert_eq!(all.len(), 8);
        let [black, _hidden, spot, stroke, _alpha, _image, grey, words] = all[..] else {
            unreachable!()
        };
        for scale in [1.0, 4.0] {
            let pick = |session: &mut Session<'_>, x: f32, y: f32| {
                session.pick_color(0, (x, y), scale, &NONE).unwrap()
            };
            let got = pick(session, 30.0, 30.0);
            assert_eq!((got.source, got.object), (PickSource::Fill, Some(black.0)));
            assert_eq!(got.swatch.color.space, ColorSpace::Cmyk);
            assert!(near(&got.swatch.color.components, &[0.0, 0.0, 0.0, 1.0]));

            let got = pick(session, 60.0, 60.0);
            assert_eq!((got.source, got.object), (PickSource::Fill, Some(spot.0)));
            assert_eq!(got.swatch.color.space, ColorSpace::Named);
            assert_eq!(got.swatch.named.unwrap().colorants, ["PANTONE 185"]);

            let got = pick(session, 130.0, 45.0);
            assert_eq!(
                (got.source, got.object),
                (PickSource::Stroke, Some(stroke.0))
            );
            assert_eq!(got.swatch.rgb, [255, 0, 0]);
            // 描边框的里面是白纸
            let got = pick(session, 155.0, 45.0);
            assert_eq!((got.source, got.object), (PickSource::Pixel, None));
            assert_eq!(got.swatch.rgb, [255, 255, 255]);

            // 半透明：看到的颜色
            let got = pick(session, 50.0, 160.0);
            assert_eq!((got.source, got.object), (PickSource::Pixel, None));
            assert!(near_rgb(got.swatch.rgb, [128, 128, 255], 2), "{got:?}");
            assert_eq!(got.swatch.color.space, ColorSpace::Rgb);

            // 图片
            let got = pick(session, 150.0, 150.0);
            assert_eq!((got.source, got.object), (PickSource::Pixel, None));
            assert!(near_rgb(got.swatch.rgb, [10, 200, 90], 2), "{got:?}");

            // 字的笔画
            let got = pick(session, 30.0, 240.0);
            assert_eq!((got.source, got.object), (PickSource::Fill, Some(words.0)));
            assert_eq!(got.swatch.color.space, ColorSpace::Cmyk);
            assert!(near(&got.swatch.color.components, &[0.0, 1.0, 0.0, 0.0]));
            // 字的两竖之间：下面有东西就是它，没有就是纸
            let got = pick(session, 50.0, 231.0);
            assert_eq!((got.source, got.object), (PickSource::Fill, Some(grey.0)));
            assert_eq!(got.swatch.color.space, ColorSpace::Gray);
            let got = pick(session, 50.0, 270.0);
            assert_eq!((got.source, got.object), (PickSource::Pixel, None));
            assert_eq!(got.swatch.rgb, [255, 255, 255]);
        }
        refused(session.pick_color(0, (250.0, 10.0), 1.0, &NONE));
        refused(session.pick_color(0, (f32::NAN, 10.0), 1.0, &NONE));
        for scale in [0.0, -1.0, 1000.0, f32::INFINITY, f32::NAN] {
            refused(session.pick_color(0, (30.0, 30.0), scale, &NONE));
        }
        assert_eq!(session.version(), 0, "只读");
    });
}

#[test]
fn the_eyedropper_looks_through_objects_hidden_in_the_editor() {
    with_session(eyedropper(), |_, session| {
        let all = ids(session, 0);
        let [black, _, spot, _, _, image, grey, words] = all[..] else {
            unreachable!()
        };
        let mut pick = |at: (f32, f32), hidden: &[ObjectId]| {
            let hidden = hidden.iter().copied().collect();
            let got = session.pick_color(0, at, 2.0, &hidden).unwrap();
            (got.source, got.object, got.swatch.rgb)
        };
        let white = [255, 255, 255];
        // 专色方块压着黑方块的一角：藏起专色看到黑，两个都藏起来是白纸
        assert_eq!(pick((60.0, 60.0), &[]).1, Some(spot.0));
        assert_eq!(pick((60.0, 60.0), &[spot]).1, Some(black.0));
        assert_eq!(
            pick((60.0, 60.0), &[spot, black]),
            (PickSource::Pixel, None, white)
        );
        // 图片、字
        assert_eq!(
            pick((150.0, 150.0), &[image]),
            (PickSource::Pixel, None, white)
        );
        assert_eq!(pick((30.0, 240.0), &[grey]).1, Some(words.0));
        assert_eq!(
            pick((30.0, 240.0), &[words]),
            (PickSource::Pixel, None, white)
        );
        // 对不上的编号当没有
        assert_eq!(pick((60.0, 60.0), &[ObjectId(9999)]).1, Some(spot.0));
    });
}

/// 画布上画着批注：点在批注上取到的是看到的颜色（批注盖着对象也一样），别处照旧给对象原来的颜色；藏着的批注不算。
#[test]
fn the_eyedropper_sees_the_annotations_drawn_on_the_canvas() {
    let annot = |rect: &str, flags: u32, appearance: u32| {
        text(&format!(
            "<< /Type /Annot /Subtype /Stamp /Rect [{rect}] /F {flags} /AP << /N {appearance} 0 R >> >>"
        ))
    };
    let appearance = |paint: &str| {
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 40 40]",
            format!("{paint} rg 0 0 40 40 re f").as_bytes(),
        )
    };
    let bytes = one_page(
        "200 200",
        "",
        "/Annots [5 0 R 7 0 R]",
        "0 0 0 1 k 40 40 30 30 re f",
        &[
            annot("50 50 90 90", 4, 6),
            appearance("1 0 0"),
            // 带 Hidden：画布上不画
            annot("120 120 160 160", 6, 8),
            appearance("0 1 0"),
        ],
    );
    with_session(bytes, |_, session| {
        let square = ids(session, 0)[0];
        for scale in [1.0, 3.0] {
            let mut pick = |x: f32, y: f32| {
                let got = session.pick_color(0, (x, y), scale, &NONE).unwrap();
                (got.source, got.object, got.swatch.rgb)
            };
            // 批注没盖到的那一角：对象原来的颜色
            let (source, object, _) = pick(44.0, 44.0);
            assert_eq!((source, object), (PickSource::Fill, Some(square.0)));
            // 批注盖着对象、盖着白纸：看到的红
            assert_eq!(pick(60.0, 60.0), (PickSource::Pixel, None, [255, 0, 0]));
            assert_eq!(pick(80.0, 80.0), (PickSource::Pixel, None, [255, 0, 0]));
            // 藏着的批注、什么也没有的地方：白纸
            assert_eq!(
                pick(140.0, 140.0),
                (PickSource::Pixel, None, [255, 255, 255])
            );
            assert_eq!(
                pick(100.0, 20.0),
                (PickSource::Pixel, None, [255, 255, 255])
            );
        }
        // 对象藏起来以后，批注照样看得见
        let hidden: BTreeSet<ObjectId> = [square].into_iter().collect();
        let got = session.pick_color(0, (60.0, 60.0), 2.0, &hidden).unwrap();
        assert_eq!(
            (got.source, got.swatch.rgb),
            (PickSource::Pixel, [255, 0, 0])
        );
        let got = session.pick_color(0, (44.0, 44.0), 2.0, &hidden).unwrap();
        assert_eq!(
            (got.source, got.swatch.rgb),
            (PickSource::Pixel, [255, 255, 255])
        );
        assert_eq!(session.version(), 0, "只读");
    });
}

#[test]
fn the_eyedropper_follows_page_rotation_and_crop_box() {
    let bytes = one_page(
        "200 300",
        "",
        "/CropBox [20 30 180 270] /Rotate 90",
        "0 0 0 1 k 40 40 30 30 re f",
        &[],
    );
    with_session(bytes, |_, session| {
        let square = ids(session, 0)[0];
        for scale in [0.5, 2.0] {
            let got = session.pick_color(0, (55.0, 55.0), scale, &NONE).unwrap();
            assert_eq!((got.source, got.object), (PickSource::Fill, Some(square.0)));
            assert_eq!(got.swatch.color.space, ColorSpace::Cmyk);
            let got = session.pick_color(0, (100.0, 100.0), scale, &NONE).unwrap();
            assert_eq!((got.source, got.object), (PickSource::Pixel, None));
        }
        refused(session.pick_color(0, (10.0, 10.0), 1.0, &NONE));
    });
}
