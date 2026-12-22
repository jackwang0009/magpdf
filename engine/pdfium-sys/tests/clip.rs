//! 借临时页改对象：套矩形剪切、放回指定的内容流（`Document::place_in_stream`）、复制对象
//! （`Document::clone_object`）。
//! 同一进程只能有一个 Library，所以测试串行跑。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Mutex;

use pdfium_sys::{Bitmap, Document, Library, Matrix, ObjectKind, Rect, RenderOptions, SaveFlags};

static SERIAL: Mutex<()> = Mutex::new(());

const WHITE: [u8; 4] = [255, 255, 255, 255];

/// 100×100 像素、每个像素颜色都不一样。
fn pixels() -> Vec<u8> {
    (0..100u8)
        .flat_map(|y| (0..100u8).flat_map(move |x| [x * 2, y * 2, 40, 255]))
        .collect()
}

/// 一页 200×200 pt，一张 100×100 像素的图，左下角在 (50, 50)，一个像素正好 1 pt。
fn with_image(lib: &Library) -> Document<'_> {
    let doc = Document::create(lib).unwrap();
    {
        let page = doc.add_blank_page(0, 200.0, 200.0).unwrap();
        let mut image = page.image_from_bgra(100, 100, &mut pixels()).unwrap();
        image
            .as_object()
            .set_matrix(Matrix {
                a: 100.0,
                b: 0.0,
                c: 0.0,
                d: 100.0,
                e: 50.0,
                f: 50.0,
            })
            .unwrap();
        page.attach(&mut image, 0).unwrap();
        page.generate_content().unwrap();
    }
    reopened(lib, &doc)
}

/// 一页三条内容流，一个对象一条：红块、图、蓝块，图放在第 `image_at` 条；别的两条顺序不变，蓝块盖住图的
/// 右上角。返回文档和从下到上的对象种类。
fn three_streams(lib: &Library, image_at: usize) -> (Document<'_>, Vec<ObjectKind>) {
    let image: Vec<u8> = (0..4u8).flat_map(|i| [i * 60, 200, 40]).collect();
    let mut streams = vec![
        ("1 0 0 rg 0 0 80 80 re f", ObjectKind::Path),
        ("0 0 1 rg 100 100 80 80 re f", ObjectKind::Path),
    ];
    streams.insert(
        image_at,
        ("q 100 0 0 100 50 50 cm /Im0 Do Q", ObjectKind::Image),
    );
    let mut objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents [4 0 R 5 0 R 6 0 R] \
          /Resources << /XObject << /Im0 7 0 R >> >> >>"
            .to_vec(),
    ];
    for (stream, _) in &streams {
        objects.push(stream_object("", stream.as_bytes()));
    }
    objects.push(stream_object(
        "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
         /BitsPerComponent 8",
        &image,
    ));
    let doc = Document::load_bytes(lib, build_pdf(&objects), None).unwrap();
    (doc, streams.iter().map(|(_, kind)| *kind).collect())
}

fn stream_object(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut object = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    object.extend_from_slice(data);
    object.extend_from_slice(b"\nendstream");
    object
}

fn build_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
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

fn reopened<'lib>(lib: &'lib Library, doc: &Document<'_>) -> Document<'lib> {
    let bytes = doc.save_to_vec(SaveFlags::default()).unwrap();
    Document::load_bytes(lib, bytes, None).unwrap()
}

fn picture(doc: &Document<'_>) -> Bitmap {
    let page = doc.load_page(0).unwrap();
    page.render(RenderOptions::dpi(72.0)).unwrap()
}

/// `after` 在 `x`、`y`（位图坐标）里面和 `before` 一样、外面是白的。
fn assert_cropped(
    before: &Bitmap,
    after: &Bitmap,
    x: std::ops::Range<u32>,
    y: std::ops::Range<u32>,
) {
    for row in 0..before.height() {
        for column in 0..before.width() {
            let expected = if x.contains(&column) && y.contains(&row) {
                before.pixel(column, row)
            } else {
                WHITE
            };
            assert_eq!(after.pixel(column, row), expected, "({column}, {row})");
        }
    }
}

const CROP: Rect = Rect {
    left: 70.0,
    bottom: 60.0,
    right: 120.0,
    top: 130.0,
};

#[test]
fn a_clipped_image_shows_only_the_part_inside_and_survives_saving() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let doc = with_image(&lib);
    let before = picture(&doc);
    let page = doc.keep_page(0).unwrap();
    // 主解析里的留着备用，套剪切的是第二份解析里的
    let spare = doc.load_page(0).unwrap().detach_at(0).unwrap();
    let mut clipped = doc.place_in_stream(spare, 0, Some(CROP)).unwrap();

    assert_eq!(doc.page_count(), 1, "临时页要删掉");
    let bounds = clipped.as_object().clip_path_bounds().unwrap();
    assert_eq!(
        (bounds.left, bounds.bottom, bounds.right, bounds.top),
        (CROP.left, CROP.bottom, CROP.right, CROP.top)
    );
    let paths = clipped.as_object().clip_paths();
    assert_eq!(paths.len(), 1);
    assert!(paths[0][0].starts && paths[0].iter().all(|p| !p.curve));

    let mut original = page.detach_at(0).unwrap();
    page.attach(&mut clipped, 0).unwrap();
    page.generate_content().unwrap();
    let saved = reopened(&lib, &doc);
    // 位图自顶向下：y 60–130 是第 70–140 行
    assert_cropped(&before, &picture(&saved), 70..120, 70..140);
    let live = page.render(RenderOptions::dpi(72.0)).unwrap();
    assert_cropped(&before, &live, 70..120, 70..140);

    // 换回原来的，画面和没裁过一样
    page.detach_at(0).unwrap();
    page.attach(&mut original, 0).unwrap();
    page.generate_content().unwrap();
    assert_eq!(picture(&reopened(&lib, &doc)).bgra(), before.bgra());
}

#[test]
fn a_clip_around_the_whole_object_is_dropped() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let doc = with_image(&lib);
    let spare = doc.load_page(0).unwrap().detach_at(0).unwrap();
    let whole = Rect {
        left: 40.0,
        bottom: 40.0,
        right: 160.0,
        top: 160.0,
    };
    let clipped = doc.place_in_stream(spare, 0, Some(whole)).unwrap();
    assert_eq!(clipped.as_object().clip_path_count(), 0);
}

/// 页面上的对象种类，从下到上。
fn kinds(doc: &Document<'_>) -> Vec<ObjectKind> {
    doc.load_page(0)
        .unwrap()
        .objects()
        .map(|object| object.kind())
        .collect()
}

#[test]
fn an_object_placed_back_into_its_stream_keeps_its_place() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    for stream in 0..3 {
        for clip in [None, Some(CROP)] {
            let (doc, order) = three_streams(&lib, stream);
            let before = picture(&doc);
            let page = doc.keep_page(0).unwrap();
            let spare = doc.load_page(0).unwrap().detach_at(stream).unwrap();
            let mut placed = doc.place_in_stream(spare, stream, clip).unwrap();
            assert_eq!(doc.page_count(), 1, "临时页要删掉");
            drop(page.detach_at(stream).unwrap());
            page.attach(&mut placed, stream).unwrap();
            page.generate_content().unwrap();
            let saved = reopened(&lib, &doc);
            assert_eq!(kinds(&saved), order, "流 {stream} 剪切 {clip:?}");
            let after = picture(&saved);
            if clip.is_none() {
                assert_eq!(after.bgra(), before.bgra(), "流 {stream}");
            } else {
                // 蓝块和图叠着的地方、红块照旧，图露出来的部分照旧，剪掉的部分是白的
                for (x, y) in [(110, 85), (10, 190), (75, 100), (90, 130)] {
                    assert_eq!(
                        after.pixel(x, y),
                        before.pixel(x, y),
                        "流 {stream} ({x}, {y})"
                    );
                }
                assert_eq!(after.pixel(55, 100), WHITE);
            }
        }
    }
}

#[test]
fn a_cloned_image_can_be_replaced_without_touching_the_original() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    let doc = with_image(&lib);
    let before = picture(&doc);
    let page = doc.keep_page(0).unwrap();
    let copy = doc.clone_object(0, 0).unwrap();
    assert_eq!(doc.page_count(), 1);
    let bounds = copy.as_object().bounds().unwrap();
    assert!(
        (bounds.left - 50.0).abs() < 0.01 && (bounds.top - 150.0).abs() < 0.01,
        "{bounds:?}"
    );
    assert_eq!(copy.as_object().clip_path_count(), 0);
    let mut green: Vec<u8> = [0u8, 255, 0, 255].repeat(4);
    copy.as_object().set_image_bgra(2, 2, &mut green).unwrap();
    // 原来的那个对象没变
    let original = page.object(0).unwrap();
    assert_eq!(original.image_pixel_size(), Some((100, 100)));
    page.generate_content().unwrap();
    assert_eq!(picture(&reopened(&lib, &doc)).bgra(), before.bgra());

    let mut copy = copy;
    page.detach_at(0).unwrap();
    page.attach(&mut copy, 0).unwrap();
    page.generate_content().unwrap();
    let after = picture(&reopened(&lib, &doc));
    assert_eq!(after.pixel(100, 100), [0, 255, 0, 255]);
}

#[test]
fn a_clone_of_an_image_hanging_off_the_page_keeps_its_place_and_clip() {
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let lib = Library::init().unwrap();
    // 图伸到页面左下方外面，带一个矩形剪切（不包住整个图，解析时留着）
    let content = b"q -40 -30 80 90 re W n q 100 0 0 100 -50 -40 cm /Im0 Do Q Q";
    let image: Vec<u8> = (0..4u8).flat_map(|i| [i * 60, 200, 40]).collect();
    let objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Rotate 90 /Contents 4 0 R \
          /Resources << /XObject << /Im0 5 0 R >> >> >>"
            .to_vec(),
        stream_object("", content),
        stream_object(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8",
            &image,
        ),
    ];
    let doc = Document::load_bytes(&lib, build_pdf(&objects), None).unwrap();
    let original = doc.load_page(0).unwrap();
    let original = original.object(0).unwrap();
    let copy = doc.clone_object(0, 0).unwrap();
    let copy = copy.as_object();
    for (a, b) in [
        (copy.bounds(), original.bounds()),
        (copy.clip_path_bounds(), original.clip_path_bounds()),
    ] {
        let (a, b) = (a.unwrap(), b.unwrap());
        for (x, y) in [
            (a.left, b.left),
            (a.bottom, b.bottom),
            (a.right, b.right),
            (a.top, b.top),
        ] {
            assert!((x - y).abs() < 0.01, "{a:?} 应为 {b:?}");
        }
    }
    assert_eq!(copy.clip_path_count(), original.clip_path_count());
}
