//! 打印跳过界面上隐藏的对象靠的前提：会话里的层级序号（[`Session::present_z_indices`]）在
//! [`Session::extract_pages`] 写出来的文件重新打开之后指的是同一个对象。打印任务拿到的就是那份文件和这些序号。

use std::collections::BTreeSet;

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use pdfium_sys::{
    Document, LayerFilter, Library, ObjectKind, PageSurface, PixelRect, RenderFlags,
    render_rect_filtered,
};

use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{ObjectId, ObjectSummary, Session, ZOrder};
use crate::image_component::{ImageAsset, ImageKind};
use crate::overlay::{Base, BaseCut, create};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

// ---- 样本 ----

/// 手写一份 PDF：`objects[i]` 是第 i + 1 号对象，1 号是文档目录。
fn raw_pdf(objects: &[String]) -> Vec<u8> {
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

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 两页 300 × 400 pt 的样本。第 1 页从下到上：红块、一行字 FIRST、内容组（两块加一行字）、图片、蓝块、一行字
/// SECOND、绿线；第 2 页是品红块和一行字。
fn sample() -> Vec<u8> {
    let first = "1 0 0 rg 20 340 60 30 re f BT /F 16 Tf 0 g 20 310 Td (FIRST) Tj ET\n\
        q 1 0 0 1 100 300 cm /G Do Q q 40 0 0 40 20 240 cm /I Do Q\n\
        0 0 1 rg 20 200 60 30 re f BT /F 16 Tf 0 g 20 170 Td (SECOND) Tj ET 0 0.6 0 RG 3 w 20 150 m 150 150 l S";
    let second = "1 0 1 rg 20 340 60 30 re f BT /F 16 Tf 0 g 20 310 Td (OTHER) Tj ET";
    let group =
        "0.5 g 0 0 30 30 re f 1 0.5 0 rg 40 10 30 30 re f BT /F 10 Tf 0 g 0 45 Td (GROUP) Tj ET";
    let resources = "<< /Font << /F 7 0 R >> /XObject << /G 8 0 R /I 9 0 R >> >>";
    let page = |contents: usize| {
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources {resources} \
             /Contents {contents} 0 R >>"
        )
    };
    raw_pdf(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>".to_owned(),
        page(4),
        stream("", first),
        page(6),
        stream("", second),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 80 60] /Resources << /Font << /F 7 0 R >> >>",
            group,
        ),
        stream(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            "FF000000FF000000FF808080>",
        ),
    ])
}

fn component(kind: ComponentKind, content: &str, size: f32) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: content.to_owned(),
        size,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn picture() -> ImageAsset {
    let pixels = image::RgbaImage::from_fn(20, 20, |x, y| {
        image::Rgba([
            0,
            u8::try_from(x * 12).unwrap_or(255),
            u8::try_from(y * 12).unwrap_or(255),
            255,
        ])
    });
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(&pixels, 20, 20, ExtendedColorType::Rgba8)
        .expect("编码 PNG");
    ImageAsset::decode("图.png", bytes).expect("认得出 PNG")
}

fn open<'lib>(lib: &'lib Library, bytes: &[u8]) -> Session<'lib> {
    Session::from_document(
        lib,
        Document::load_bytes(lib, bytes.to_vec(), None).expect("打开"),
    )
}

fn ids(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    session
        .objects(page)
        .expect("列对象")
        .iter()
        .map(|object| object.id)
        .collect()
}

// ---- 比对 ----

/// 只画第 `page` 页的第 `z` 个对象，背景全透明。
fn only(doc: &Document<'_>, page: usize, z: usize) -> Vec<u8> {
    let page = doc.page(page).expect("取页");
    let surface = PageSurface::new(&page, 1.5);
    let rect = PixelRect {
        x: 0,
        y: 0,
        width: surface.width,
        height: surface.height,
    };
    render_rect_filtered(
        &page,
        surface,
        rect,
        RenderFlags::NONE,
        0,
        LayerFilter::Only(&[z]),
    )
    .expect("渲染一个对象")
    .bgra()
    .to_vec()
}

/// 两个对象列出来的样子一样（编号、页号、是不是本次新加的除外）。
fn same_summary(a: &ObjectSummary, b: &ObjectSummary) -> bool {
    let close = match (a.bounds, b.bounds) {
        (Some(a), Some(b)) => [
            (a.left, b.left),
            (a.bottom, b.bottom),
            (a.right, b.right),
            (a.top, b.top),
        ]
        .iter()
        .all(|(x, y)| (x - y).abs() < 0.01),
        (None, None) => true,
        _ => false,
    };
    close
        && a.z == b.z
        && a.kind == b.kind
        && a.component == b.component
        && a.backdrop == b.backdrop
        && a.ocr_text == b.ocr_text
        && a.image.is_some() == b.image.is_some()
}

/// 会话里 `page` 页（一直开着、改过的那一份）和导出文件第 `at` 页：对象一样多，每个序号上是同一个对象——种类、
/// 位置、组件一样，单独画出来逐个像素一样。
fn assert_same_objects(
    session: &mut Session<'_>,
    page: usize,
    exported: &mut Session<'_>,
    at: usize,
) {
    let before = session.objects(page).expect("列对象");
    let after = exported.objects(at).expect("列导出的对象");
    assert_eq!(
        before.len(),
        after.len(),
        "导出的第 {at} 页对象个数：{before:?}\n{after:?}"
    );
    for (z, (a, b)) in before.iter().zip(&after).enumerate() {
        assert!(same_summary(a, b), "第 {at} 页第 {z} 个：{a:?}\n{b:?}");
        let shown = only(session.document(), page, z);
        assert!(
            shown.as_chunks::<4>().0.iter().any(|pixel| pixel[3] > 0),
            "前提：第 {at} 页第 {z} 个画得出东西"
        );
        assert!(
            shown == only(exported.document(), at, z),
            "第 {at} 页第 {z} 个画出来不一样：{a:?}"
        );
    }
}

// ---- 测试 ----

/// 有组件、内容组、文字、图片，删过对象、调过层级、撤销重做过的页：导出来（页按打印的先后，有重复的）重新打开，
/// 每个序号上还是同一个对象。导出的文件当文档重新打开再改一轮、再导出，也一样。
#[test]
fn z_indices_name_the_same_objects_in_the_extracted_file() {
    with_lib(|lib| {
        use ObjectKind::{Form, Image, Path, Text};

        let mut session = open(lib, &sample());
        assert_eq!(session.check_fidelity(0).unwrap(), None, "样本能改");
        let kinds: Vec<ObjectKind> = session
            .objects(0)
            .unwrap()
            .iter()
            .map(|object| object.kind)
            .collect();
        assert_eq!(
            kinds,
            [Path, Text, Form, Image, Path, Text, Path],
            "前提：样本的对象"
        );
        let original = ids(&mut session, 0);

        // 调层级：内容组下移一层，第二行字挪到最下面。要赶在放组件之前：刚放上去的组件在另一段内容流里
        session.reorder(&[original[2]], ZOrder::Backward).unwrap();
        session.reorder(&[original[5]], ZOrder::Index(0)).unwrap();
        // 删掉一行原有的字和一个原有的路径
        session.delete(&[original[1], original[4]]).unwrap();

        let (code, _) = session
            .place_component(
                0,
                &component(ComponentKind::Code128, "MAG-1", 30.0),
                (100.0, 290.0),
            )
            .unwrap();
        let (text, _) = session
            .place_component(
                0,
                &component(ComponentKind::Text, "放上去的字", 14.0),
                (100.0, 240.0),
            )
            .unwrap();
        let kind = ComponentKind::Qr;
        let (qr, _) = session
            .place_component(
                0,
                &component(kind, "QR-1", kind.default_size()),
                (220.0, 240.0),
            )
            .unwrap();
        let (image, _) = session
            .place_image(0, ImageKind::Image, picture(), (180.0, 150.0))
            .unwrap();
        session.delete(&[text]).unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        session.redo().unwrap();
        assert_eq!(
            ids(&mut session, 0),
            [
                original[5],
                original[0],
                original[2],
                original[3],
                original[6],
                code,
                text,
                qr,
                image
            ],
            "前提：层级变了，删掉的不在"
        );

        // 导出的页按打印的先后：第 2 页、第 1 页打两遍
        let pages = [1, 0, 0];
        let bytes = session.extract_pages(&pages).unwrap();
        let mut exported = open(lib, &bytes);
        for (at, &page) in pages.iter().enumerate() {
            assert_same_objects(&mut session, page, &mut exported, at);
        }

        // 第二轮：导出的文件当文档打开（页面重新解析过、分在几段内容流里），调层级、删组件，再导出
        let mut again = open(lib, &bytes);
        assert_eq!(again.check_fidelity(1).unwrap(), None);
        let listed = ids(&mut again, 1);
        again.reorder(&[listed[2]], ZOrder::Backward).unwrap();
        again.delete(&[listed[5]]).unwrap();
        let bytes = again.extract_pages(&[1]).unwrap();
        let mut exported = open(lib, &bytes);
        assert_same_objects(&mut again, 1, &mut exported, 0);
    });
}

/// 套打文档：底图（最下面的 Form）和放上去的组件；导出时还要补图层登记，序号照样对得上。
#[test]
fn z_indices_name_the_same_objects_in_extracted_overlay_documents() {
    with_lib(|lib| {
        let base = Base::open(lib, sample()).expect("打开底图");
        let preview = base.preview(0, 100).expect("预览");
        let cut = BaseCut {
            page: 0,
            crop: [0.0, 0.0, preview.page_width, preview.page_height],
            scale: 1.0,
        };
        let made = create(lib, &base, &cut).expect("新建套打文档");
        let mut session = open(lib, &made);
        session
            .place_component(
                0,
                &component(ComponentKind::Code128, "FILLED", 30.0),
                (60.0, 200.0),
            )
            .unwrap();
        session
            .place_component(
                0,
                &component(ComponentKind::Text, "填上的字", 14.0),
                (60.0, 100.0),
            )
            .unwrap();
        let objects = session.objects(0).unwrap();
        assert!(objects[0].backdrop, "前提：最下面是底图");
        assert_eq!(objects.len(), 3);

        let bytes = session.extract_pages(&[0]).unwrap();
        let mut exported = open(lib, &bytes);
        assert_same_objects(&mut session, 0, &mut exported, 0);
    });
}

/// 只认这一页上的编号：别的页的、删掉的、从来没有过的当没有；撤销删除回来的照样认。
#[test]
fn present_z_indices_skip_ids_that_are_not_on_the_page() {
    with_lib(|lib| {
        let mut session = open(lib, &sample());
        let first = ids(&mut session, 0);
        let hidden: BTreeSet<ObjectId> = [first[3], first[0], first[5], ObjectId(999_999)]
            .into_iter()
            .collect();
        assert_eq!(session.present_z_indices(0, &hidden), [0, 3, 5]);
        assert!(
            session.present_z_indices(1, &hidden).is_empty(),
            "这一页的对象还没有列过"
        );
        let second = ids(&mut session, 1);
        assert!(session.present_z_indices(1, &hidden).is_empty(), "别的页的");

        let mut both = hidden.clone();
        both.insert(second[1]);
        assert_eq!(session.present_z_indices(0, &both), [0, 3, 5]);
        assert_eq!(session.present_z_indices(1, &both), [1]);

        session.delete(&[first[3]]).unwrap();
        assert_eq!(
            session.present_z_indices(0, &hidden),
            [0, 4],
            "删掉的当没有"
        );
        session.undo().unwrap();
        assert_eq!(session.present_z_indices(0, &hidden), [0, 3, 5]);
    });
}
