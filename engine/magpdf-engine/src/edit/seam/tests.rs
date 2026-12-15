//! 骑缝章的测试（《组件参数定义》4.11）：怎么切、摆在哪、撤销重做、存盘重开、整组删除、报错。
//!
//! 测试用的印章是 `W`×`H` 像素，整枚印章的宽取 `W` pt：一个像素正好一个 pt，页面按 72 dpi 渲染时一个像素对一个
//! 像素，每个像素的颜色原样出来。印章的每一列、每一行颜色都不一样（`pixel`），切错了、摆错了、颠倒了都看得出来。
//! 按像素切的规则、切下来的像素和原图一不一样，在 `image_component` 的测试里直接查数据。

use std::path::PathBuf;
use std::sync::Arc;

use image::{
    ExtendedColorType, ImageEncoder, RgbaImage,
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
};
use pdfium_sys::{Bitmap, Document, Library, Matrix, Rect, RenderOptions};

use super::{SEAM_MAX_PAGES, SEAM_WIDTH_MAX_MM, SEAM_WIDTH_MIN_MM, SeamPlaced, check_seam_numbers};
use crate::edit::{Change, EditError, HitMode, ObjectId, ObjectSummary, Session};
use crate::image_component::{ImageAsset, ImageKind, SealPicture, SeamEdge, SeamPart};

/// 测试印章的宽、高（像素）。
const W: u32 = 64;
const H: u32 = 32;
/// 默认的页面：宽 100 pt、高 60 pt。印章高 32 pt，上下居中时顶边在 14 pt。
const PAGE: (f32, f32) = (100.0, 60.0);
const PT_PER_MM: f64 = 72.0 / 25.4;

type Placed = Result<(SeamPlaced, Change), EditError>;

/// 印章图片第 `column` 列、第 `row` 行的像素 `[r, g, b, a]`。`holes` 为真时每第 5 列是全透明的。
fn pixel(column: u32, row: u32, holes: bool) -> [u8; 4] {
    let alpha = if holes && column.is_multiple_of(5) {
        0
    } else {
        255
    };
    [
        (column * 37 + 11) as u8,
        (row * 53 + 7) as u8,
        ((column * 5 + row * 3) % 180 + 40) as u8,
        alpha,
    ]
}

fn stamp_of(width: u32, height: u32, holes: bool) -> RgbaImage {
    RgbaImage::from_fn(width, height, |column, row| {
        image::Rgba(pixel(column, row, holes))
    })
}

fn stamp_image(holes: bool) -> RgbaImage {
    stamp_of(W, H, holes)
}

fn png_of(image: &RgbaImage) -> Vec<u8> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(
            image,
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .unwrap();
    png
}

/// 不带透明通道的 JPEG（透明的像素按它们的 RGB 值编进去，不另外垫底色）。
fn jpeg_of(image: &RgbaImage) -> Vec<u8> {
    let rgb: Vec<u8> = image.pixels().flat_map(|p| [p[0], p[1], p[2]]).collect();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 92)
        .encode(&rgb, image.width(), image.height(), ExtendedColorType::Rgb8)
        .unwrap();
    jpeg
}

fn picture_of(image: &RgbaImage) -> SealPicture {
    SealPicture::decode("公章.png", &png_of(image)).unwrap()
}

/// 每页一张白纸，尺寸按 `sizes`。
fn with_pages(sizes: &[(f32, f32)], f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let mut session = Session::create(&lib).expect("空文档");
    for &(width, height) in sizes {
        session.add_blank_page(width, height).expect("空白页");
    }
    session.set_history_limit(1000);
    f(&lib, &mut session);
}

/// 同一尺寸的 `count` 页。
fn with_papers(count: usize, f: impl FnOnce(&Library, &mut Session<'_>)) {
    with_pages(&vec![PAGE; count], f);
}

/// 最小的 PDF：每页一段页面字典里的键（`/MediaBox`、`/Rotate`、`/CropBox`……），没有内容。
fn pdf_with_pages(pages: &[&str]) -> Vec<u8> {
    use std::io::Write as _;

    let kids: Vec<String> = (0..pages.len()).map(|i| format!("{} 0 R", i + 3)).collect();
    let mut objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        format!(
            "<< /Type /Pages /Kids [{}] /Count {} >>",
            kids.join(" "),
            pages.len()
        )
        .into_bytes(),
    ];
    objects.extend(
        pages
            .iter()
            .map(|keys| format!("<< /Type /Page /Parent 2 0 R {keys} >>").into_bytes()),
    );
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::with_capacity(objects.len());
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        writeln!(out, "{} 0 obj", i + 1).unwrap();
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    writeln!(out, "xref\n0 {}", objects.len() + 1).unwrap();
    out.extend_from_slice(b"0000000000 65535 f \n");
    for offset in offsets {
        writeln!(out, "{offset:010} 00000 n ").unwrap();
    }
    writeln!(
        out,
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF",
        objects.len() + 1
    )
    .unwrap();
    out
}

/// 从一份 PDF 的字节开一个会话（文件里本来就有的页，保存时能增量保存）。
fn with_pdf(pdf: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, pdf, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    session.set_history_limit(1000);
    f(&lib, &mut session);
}

/// 存成的新文件再打开：另一个会话，什么都不记得。
fn reopened<'lib>(lib: &'lib Library, bytes: Arc<Vec<u8>>) -> Session<'lib> {
    let doc = Document::load_shared(lib, bytes, None).unwrap();
    let mut session = Session::from_document(lib, doc);
    session.set_history_limit(1000);
    session
}

fn corpus(name: &str) -> PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/corpus/synthetic")
        .join(name)
}

fn render(doc: &Document<'_>, page: usize) -> Bitmap {
    doc.page(page)
        .unwrap()
        .render(RenderOptions::default())
        .unwrap()
}

/// 第 `strip` 条（0 起，一共 `count` 条）占原图的哪几列：边界是 `round(i·W/n)`（这里用浮点算，
/// 和引擎里的整数算法互相对一对）。
fn columns(count: usize, strip: usize) -> (u32, u32) {
    let edge = |i: usize| (i as f64 * f64::from(W) / count as f64).round() as u32;
    (edge(strip), edge(strip + 1))
}

/// 第 `k` 个页（0 起）拿第几条竖条。
fn strip_of(edge: SeamEdge, k: usize, count: usize) -> usize {
    match edge {
        SeamEdge::Right => k,
        SeamEdge::Left => count - 1 - k,
    }
}

/// 盖在白纸上渲染出来的颜色 `[r, g, b]`：正片叠底、不透明度 0.95，每个通道是 0.05·255 + 0.95·原色；
/// 全透明的像素还是纸的白色。
fn on_paper(pixel: [u8; 4]) -> [u8; 3] {
    let alpha = f32::from(pixel[3]) / 255.0 * 0.95;
    [pixel[0], pixel[1], pixel[2]]
        .map(|c| ((1.0 - alpha) * 255.0 + alpha * f32::from(c)).round() as u8)
}

/// 渲染出来的页面（1 pt 一个像素）上，原图的第 `from..to` 列画在以 `origin` 为左上角的地方吗：
/// 每个像素都比，返回对不上的（最多 5 个）。
fn strip_problems(
    bitmap: &Bitmap,
    origin: (u32, u32),
    (from, to): (u32, u32),
    image: &RgbaImage,
) -> Vec<String> {
    let mut problems = Vec::new();
    for column in from..to {
        for row in 0..image.height() {
            let expected = on_paper(image.get_pixel(column, row).0);
            let [b, g, r, _] = bitmap.pixel(origin.0 + column - from, origin.1 + row);
            if [r, g, b]
                .iter()
                .zip(&expected)
                .any(|(got, want)| got.abs_diff(*want) > 3)
            {
                problems.push(format!(
                    "原图第 {column} 列第 {row} 行应是 {expected:?}，渲染出来是 {:?}",
                    [r, g, b]
                ));
            }
        }
    }
    problems.truncate(5);
    problems
}

/// `inside`（`[左, 上, 右, 下]`，像素）以外的地方都是纸的白色：别处没有画上东西。
#[track_caller]
fn assert_white_outside(bitmap: &Bitmap, inside: [u32; 4], what: &str) {
    for y in 0..bitmap.height() {
        for x in 0..bitmap.width() {
            let within = x >= inside[0] && x < inside[2] && y >= inside[1] && y < inside[3];
            if !within {
                assert_eq!(
                    bitmap.pixel(x, y),
                    [255; 4],
                    "{what}：({x}, {y}) 不该有东西"
                );
            }
        }
    }
}

/// 整页是白纸。
#[track_caller]
fn assert_blank(bitmap: &Bitmap, what: &str) {
    assert_white_outside(bitmap, [0, 0, 0, 0], what);
}

/// 这一页上骑缝章的分片（图像对象，带 `seam`），按层级从下到上。
fn seams_on(session: &mut Session<'_>, page: usize) -> Vec<ObjectSummary> {
    session
        .objects(page)
        .unwrap()
        .into_iter()
        .filter(|object| object.image.as_ref().is_some_and(|i| i.seam.is_some()))
        .collect()
}

/// 这一页上各个分片的身份，按层级从下到上。
fn parts_on(session: &mut Session<'_>, page: usize) -> Vec<SeamPart> {
    seams_on(session, page)
        .into_iter()
        .filter_map(|object| object.image?.seam)
        .collect()
}

/// 每一页上的对象个数。
fn counts(session: &mut Session<'_>, pages: usize) -> Vec<usize> {
    (0..pages)
        .map(|page| session.objects(page).unwrap().len())
        .collect()
}

/// 这一页上第一个分片的包围盒（显示坐标，见 [`shown_box`]）。
fn first_seam_box(session: &mut Session<'_>, page: usize) -> [f32; 4] {
    let bounds = seams_on(session, page)[0].bounds.unwrap();
    shown_box(session, page, bounds)
}

/// 对象在页面显示坐标里的包围盒 `[左, 上, 宽, 高]`（`/Rotate` 和可见区域的原点都算在里面）。
fn shown_box(session: &Session<'_>, page: usize, bounds: Rect) -> [f32; 4] {
    let display = session
        .doc
        .page_geometry(page)
        .unwrap()
        .display_matrix()
        .unwrap();
    let a = display.apply(bounds.left, bounds.bottom);
    let b = display.apply(bounds.right, bounds.top);
    [
        a.0.min(b.0),
        a.1.min(b.1),
        (a.0 - b.0).abs(),
        (a.1 - b.1).abs(),
    ]
}

#[track_caller]
fn assert_near(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() < 0.01,
        "{what}：是 {actual}，应该是 {expected}"
    );
}

fn place(
    session: &mut Session<'_>,
    pages: &[usize],
    image: &RgbaImage,
    edge: SeamEdge,
    top: Option<f32>,
) -> SeamPlaced {
    session
        .place_seam_seal(pages, &picture_of(image), edge, W as f32, top)
        .unwrap()
        .0
}

/// 3 页、5 页，盖在右边、左边：每页一个分片；各条的宽加起来是整枚印章的宽；盖在右边时第 1 页拿最左边的一条，
/// 盖在左边时第 1 页拿最右边的一条，`index` 都是页的先后；每条贴着页面的边、上下居中；渲染出来每一页上
/// 的那一条正是原图对应的那几列（透明的列还是纸的颜色），别处是空的；各页的条拼起来是原图。
#[test]
fn strips_tile_the_picture_in_page_order_on_both_edges() {
    let image = stamp_image(true);
    for count in [3_usize, 5] {
        for edge in [SeamEdge::Right, SeamEdge::Left] {
            with_papers(count, |_, session| {
                let pages: Vec<usize> = (0..count).collect();
                let (placed, change) = session
                    .place_seam_seal(&pages, &picture_of(&image), edge, W as f32, None)
                    .unwrap();
                let what = format!("{count} 页，{edge:?}");
                assert_eq!(placed.ids.len(), count, "{what}");
                assert_eq!(placed.group.len(), 16, "{what}");
                assert_eq!(change.version, 1, "{what}");
                assert!(!change.pages_changed, "{what}");
                assert_eq!(change.pages.len(), count, "{what}");
                let mut tiled = vec![None; count];
                let mut total = 0.0;
                for (k, &page) in pages.iter().enumerate() {
                    assert_eq!(change.pages[k].page, page, "{what}");
                    assert_eq!(change.pages[k].added, [placed.ids[k]], "{what}");
                    let strips = session.objects(page).unwrap();
                    assert_eq!(strips.len(), 1, "{what}：第 {} 页一个对象", k + 1);
                    let strip = &strips[0];
                    assert_eq!(strip.id, placed.ids[k], "{what}");
                    assert!(strip.added && strip.pickable, "{what}");
                    let info = strip.image.as_ref().unwrap();
                    assert_eq!(info.kind, ImageKind::Seal, "{what}");
                    assert_eq!(info.opacity, Some(0.95), "{what}");
                    assert_eq!(
                        info.seam,
                        Some(SeamPart {
                            group: placed.group.clone(),
                            index: k as u32 + 1,
                            count: count as u32,
                        }),
                        "{what}：index 是页的先后，和盖在哪一边无关"
                    );

                    let wanted = columns(count, strip_of(edge, k, count));
                    tiled[strip_of(edge, k, count)] = Some(wanted);
                    let strip_width = wanted.1 - wanted.0;
                    assert_eq!((info.pixel_width, info.pixel_height), (strip_width, H));
                    let [left, top, width, height] =
                        shown_box(session, page, strip.bounds.unwrap());
                    assert_near(width, strip_width as f32, &what);
                    assert_near(height, H as f32, &what);
                    assert_near(top, (PAGE.1 - H as f32) / 2.0, &format!("{what} 上下居中"));
                    match edge {
                        SeamEdge::Right => {
                            assert_near(left + width, PAGE.0, &format!("{what} 贴右边"));
                        }
                        SeamEdge::Left => assert_near(left, 0.0, &format!("{what} 贴左边")),
                    }
                    total += width;

                    // 渲染出来的画面：这一条在贴边的位置，别处是白纸
                    let bitmap = render(session.document(), page);
                    let x = match edge {
                        SeamEdge::Right => PAGE.0 as u32 - strip_width,
                        SeamEdge::Left => 0,
                    };
                    let y = (PAGE.1 as u32 - H) / 2;
                    assert_eq!(
                        strip_problems(&bitmap, (x, y), wanted, &image),
                        Vec::<String>::new(),
                        "{what}：第 {} 页",
                        k + 1
                    );
                    assert_white_outside(&bitmap, [x, y, x + strip_width, y + H], &what);

                    // 点选点得到它，点到的是带 `seam` 的图片对象
                    let (hit_x, hit_y) = match edge {
                        SeamEdge::Right => (PAGE.0 - 1.0, PAGE.1 / 2.0),
                        SeamEdge::Left => (1.0, PAGE.1 / 2.0),
                    };
                    let hits = session.hit_test(page, hit_x, hit_y, HitMode::Top).unwrap();
                    assert_eq!(hits.len(), 1, "{what}");
                    assert_eq!(hits[0].id, placed.ids[k], "{what}");
                    assert_eq!(
                        hits[0].image.as_ref().and_then(|i| i.seam.as_ref()),
                        info.seam.as_ref(),
                        "{what}"
                    );
                }
                // 各条合起来正好是整张图：一列不多一列不少
                let tiled: Vec<(u32, u32)> = tiled.into_iter().map(Option::unwrap).collect();
                assert_eq!(tiled[0].0, 0, "{what}");
                assert_eq!(tiled[count - 1].1, W, "{what}");
                assert!(
                    tiled.windows(2).all(|pair| pair[0].1 == pair[1].0),
                    "{what}"
                );
                assert_near(total, W as f32, &format!("{what}：各条的宽加起来"));
            });
        }
    }
}

/// 不透明的 JPEG：解码之后和 PNG 一样切，每条存成没有损失的位图，各页的条拼起来和解码出来的原图逐像素一致
/// （渲染出来每个像素都对得上，没有再压一次的损失）。
#[test]
fn an_opaque_jpeg_is_cut_and_put_back_together_pixel_for_pixel() {
    let jpeg = jpeg_of(&stamp_image(false));
    let decoded = image::load_from_memory(&jpeg).unwrap().to_rgba8();
    assert!(decoded.pixels().all(|p| p[3] == 255));
    for edge in [SeamEdge::Right, SeamEdge::Left] {
        with_papers(4, |_, session| {
            let picture = SealPicture::decode("公章.jpg", &jpeg).unwrap();
            assert_eq!((picture.width(), picture.height()), (W, H));
            let pages: Vec<usize> = (0..4).collect();
            let (placed, _) = session
                .place_seam_seal(&pages, &picture, edge, W as f32, None)
                .unwrap();
            assert_eq!(placed.ids.len(), 4);
            // 把渲染出来的条按它在原图里的位置拼回去，再和解码出来的原图盖在白纸上的样子逐像素比
            let mut rebuilt = RgbaImage::new(W, H);
            for (k, &page) in pages.iter().enumerate() {
                let wanted = columns(4, strip_of(edge, k, 4));
                let strip_width = wanted.1 - wanted.0;
                let x = match edge {
                    SeamEdge::Right => PAGE.0 as u32 - strip_width,
                    SeamEdge::Left => 0,
                };
                let bitmap = render(session.document(), page);
                assert_eq!(
                    strip_problems(&bitmap, (x, 14), wanted, &decoded),
                    Vec::<String>::new(),
                    "{edge:?} 第 {} 页",
                    k + 1
                );
                for c in 0..strip_width {
                    for r in 0..H {
                        let [b, g, red, _] = bitmap.pixel(x + c, 14 + r);
                        rebuilt.put_pixel(wanted.0 + c, r, image::Rgba([red, g, b, 255]));
                    }
                }
            }
            for (c, r, got) in rebuilt.enumerate_pixels() {
                let want = on_paper(decoded.get_pixel(c, r).0);
                assert!(
                    [got[0], got[1], got[2]]
                        .iter()
                        .zip(&want)
                        .all(|(a, b)| a.abs_diff(*b) <= 3),
                    "{edge:?}：拼回去的第 {c} 列第 {r} 行是 {got:?}，应该是 {want:?}"
                );
            }
        });
    }
}

/// 竖直位置：省略 `top` 时每一页各自上下居中（页高不一样，位置也不一样），给了数就是这个数；
/// 页面宽不一样时每一条还是贴着各自页面的边。
#[test]
fn top_and_page_height_decide_the_vertical_position() {
    let sizes = [(100.0, 60.0), (120.0, 80.0), (90.0, 100.0)];
    let image = stamp_image(false);
    with_pages(&sizes, |_, session| {
        let placed = place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        for (k, &(page_width, page_height)) in sizes.iter().enumerate() {
            let [left, top, width, _] = first_seam_box(session, k);
            assert_near(
                top,
                (page_height - H as f32) / 2.0,
                &format!("第 {} 页居中", k + 1),
            );
            assert_near(left + width, page_width, &format!("第 {} 页贴右边", k + 1));
            assert_eq!(seams_on(session, k)[0].id, placed.ids[k]);
        }
        session.undo().unwrap();
        // 给了 `top`：每页都在离顶边 10 pt 的地方，不管页多高
        let again = place(session, &[2, 0, 1], &image, SeamEdge::Left, Some(10.0));
        for (k, &page) in [2_usize, 0, 1].iter().enumerate() {
            let [left, top, _, height] = first_seam_box(session, page);
            assert_near(top, 10.0, &format!("第 {} 页 top", page + 1));
            assert_near(height, H as f32, "高");
            assert_near(left, 0.0, "贴左边");
            let strip = &seams_on(session, page)[0];
            assert_eq!(strip.id, again.ids[k], "ids 和 pageIds 一一对应，不按页序");
            // 页的先后是 [2, 0, 1]：页 2 是第 1 个，它的 index 是 1
            let seam = strip.image.as_ref().unwrap().seam.clone().unwrap();
            assert_eq!((seam.index, seam.count), (k as u32 + 1, 3));
        }
    });
}

/// 转过方向的页（`/Rotate` 90、180、270）、可见区域不从原点开始的页（`/MediaBox` 原点不是 0、`/CropBox`）：
/// 条按显示出来的样子贴在右边（左边），上下居中，渲染出来是正的。
#[test]
fn strips_follow_rotated_and_cropped_pages() {
    let pages_spec = [
        "/MediaBox [10 20 210 120]",
        "/MediaBox [10 20 210 120] /Rotate 90",
        "/MediaBox [10 20 210 120] /Rotate 180",
        "/MediaBox [10 20 210 120] /Rotate 270",
        "/MediaBox [0 0 300 200] /CropBox [30 40 190 110]",
        "/MediaBox [0 0 300 200] /CropBox [30 40 190 110] /Rotate 270",
    ];
    let shown_sizes = [
        (200, 100),
        (100, 200),
        (200, 100),
        (100, 200),
        (160, 70),
        (70, 160),
    ];
    let image = stamp_image(true);
    for edge in [SeamEdge::Right, SeamEdge::Left] {
        with_pdf(pdf_with_pages(&pages_spec), |_, session| {
            let pages: Vec<usize> = (0..pages_spec.len()).collect();
            place(session, &pages, &image, edge, None);
            for (k, &(page_width, page_height)) in shown_sizes.iter().enumerate() {
                let what = format!("{edge:?}，第 {} 页（{}）", k + 1, pages_spec[k]);
                let wanted = columns(pages_spec.len(), strip_of(edge, k, pages_spec.len()));
                let strip_width = wanted.1 - wanted.0;
                let [left, top, width, height] = first_seam_box(session, k);
                assert_near(width, strip_width as f32, &what);
                assert_near(height, H as f32, &what);
                let y = (page_height - H) / 2;
                assert_near(top, y as f32, &format!("{what} 上下居中"));
                let x = match edge {
                    SeamEdge::Right => page_width - strip_width,
                    SeamEdge::Left => 0,
                };
                assert_near(left, x as f32, &format!("{what} 贴边"));
                let bitmap = render(session.document(), k);
                assert_eq!(
                    (bitmap.width(), bitmap.height()),
                    (page_width, page_height),
                    "{what}"
                );
                assert_eq!(
                    strip_problems(&bitmap, (x, y), wanted, &image),
                    Vec::<String>::new(),
                    "{what}：渲染出来要是正的"
                );
                assert_white_outside(&bitmap, [x, y, x + strip_width, y + H], &what);
            }
        });
    }
}

/// 几页一起盖是历史记录里的一步“盖骑缝章”：撤销一步全部拿掉（对象列表回到原样），重做一步全部回来（编号、
/// 组标识不变）；撤销之后再盖一次，是新的一组。
#[test]
fn placing_is_one_step_to_undo_and_redo() {
    let image = stamp_image(false);
    with_papers(4, |_, session| {
        let placed = place(session, &[0, 1, 2, 3], &image, SeamEdge::Right, None);
        assert_eq!(session.version(), 1);
        let history = session.history();
        assert_eq!(history.entries.len(), 1);
        assert_eq!(history.entries[0].label, "盖骑缝章");
        assert!(session.can_undo() && !session.can_redo());

        let undone = session.undo().unwrap();
        assert_eq!(undone.version, 2);
        assert_eq!(undone.pages.len(), 4);
        for (k, page) in undone.pages.iter().enumerate() {
            assert_eq!((page.page, page.removed.clone()), (k, vec![placed.ids[k]]));
        }
        for page in 0..4 {
            assert!(
                session.objects(page).unwrap().is_empty(),
                "第 {page} 页拿干净了"
            );
            assert_blank(&render(session.document(), page), "撤销之后");
        }
        let redone = session.redo().unwrap();
        assert_eq!(redone.version, 3);
        for (k, page) in redone.pages.iter().enumerate() {
            assert_eq!((page.page, page.added.clone()), (k, vec![placed.ids[k]]));
        }
        for page in 0..4 {
            let strips = seams_on(session, page);
            assert_eq!(strips.len(), 1);
            assert_eq!(strips[0].id, placed.ids[page]);
            let seam = strips[0].image.as_ref().unwrap().seam.clone().unwrap();
            assert_eq!(seam.group, placed.group);
        }

        // 撤销之后再盖一次：新的一组，新的编号
        session.undo().unwrap();
        let second = place(session, &[0, 1, 2, 3], &image, SeamEdge::Right, None);
        assert_ne!(second.group, placed.group);
        assert!(second.ids.iter().all(|id| !placed.ids.contains(id)));
        assert!(!session.can_redo(), "新命令清掉重做");
    });
}

/// 一页上已经有一组骑缝章时再盖一组：两组的组标识不一样，各自的分片各自的 `index`、`count`。
#[test]
fn a_second_group_on_the_same_pages_gets_its_own_group_id() {
    let image = stamp_image(false);
    with_papers(4, |_, session| {
        let first = place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        let second = place(session, &[1, 2, 3], &image, SeamEdge::Left, Some(5.0));
        assert_ne!(first.group, second.group);
        let part = |placed: &SeamPlaced, index: u32| SeamPart {
            group: placed.group.clone(),
            index,
            count: 3,
        };
        assert_eq!(parts_on(session, 0), [part(&first, 1)]);
        assert_eq!(parts_on(session, 1), [part(&first, 2), part(&second, 1)]);
        assert_eq!(parts_on(session, 2), [part(&first, 3), part(&second, 2)]);
        assert_eq!(parts_on(session, 3), [part(&second, 3)]);
    });
}

fn go(
    session: &mut Session<'_>,
    picture: &SealPicture,
    pages: &[usize],
    width: f32,
    top: Option<f32>,
) -> Placed {
    session.place_seam_seal(pages, picture, SeamEdge::Right, width, top)
}

#[track_caller]
fn assert_argument_error(result: Placed, what: &str) {
    assert!(
        matches!(result, Err(EditError::Argument(_))),
        "{what}：要报参数错，实际是 {result:?}"
    );
}

#[track_caller]
fn assert_key_error(result: Placed, key: &str, what: &str) {
    match result {
        Err(EditError::Component(problem)) => {
            assert_eq!(problem.key, key, "{what}：{}", problem.message);
        }
        other => panic!("{what}：要报 {key}，实际是 {other:?}"),
    }
}

/// 约定里“报错”表的每一行：都不改文档（版本、对象、撤销记录原样），`key` 是出问题的参数。
#[test]
fn bad_requests_are_refused_and_change_nothing() {
    let image = stamp_image(false);
    let wide = stamp_of(200, 40, false);
    let tall = stamp_of(W, 200, false);
    let tiny = stamp_of(3, 3, false);
    let mm = |mm: f64| (mm * PT_PER_MM) as f32;
    with_papers(60, |_, session| {
        let stamp = picture_of(&image);
        let pages = |n: usize| (0..n).collect::<Vec<usize>>();

        // pageIds：少于 2 个、多于 200 个、有重复、不在文档里
        assert_argument_error(go(session, &stamp, &[], W as f32, None), "0 页");
        assert_argument_error(go(session, &stamp, &[0], W as f32, None), "1 页");
        assert_argument_error(
            go(session, &stamp, &pages(SEAM_MAX_PAGES + 1), W as f32, None),
            "201 页",
        );
        assert_argument_error(go(session, &stamp, &[0, 1, 0], W as f32, None), "重复的页");
        assert_argument_error(go(session, &stamp, &[0, 99], W as f32, None), "页不存在");

        // width：不在 20–100 mm、不是有限的数
        for (width, what) in [
            (mm(19.9), "19.9 mm"),
            (mm(100.1), "100.1 mm"),
            (0.0, "0"),
            (-5.0, "负数"),
            (f32::NAN, "NaN"),
            (f32::INFINITY, "无穷"),
        ] {
            assert_key_error(go(session, &stamp, &pages(3), width, None), "width", what);
        }
        // top：负的、不是有限的数、印章伸出了底边（印章高 32 pt，页高 60 pt）
        for (top, what) in [
            (-1.0, "负的"),
            (f32::NAN, "NaN"),
            (f32::INFINITY, "无穷"),
            (28.1, "伸出底边 0.1 pt"),
            (60.0, "在页底"),
        ] {
            assert_key_error(
                go(session, &stamp, &pages(3), W as f32, Some(top)),
                "top",
                what,
            );
        }
        // 省略 top 时印章比某一页还高
        assert_key_error(
            go(session, &picture_of(&tall), &pages(3), W as f32, None),
            "width",
            "印章比页还高",
        );
        // 图片的像素宽度小于页数：切不出每页至少 1 列
        assert_key_error(
            go(session, &picture_of(&tiny), &pages(4), W as f32, None),
            "src",
            "3 像素宽的图切 4 条",
        );
        // 每条的宽小于 0.5 mm：20 mm 宽、50 页，每条 0.4 mm
        assert_key_error(
            go(session, &picture_of(&wide), &pages(50), mm(20.0), None),
            "pages",
            "每条不到 0.5 mm",
        );
        // 20 mm 宽、40 页，每条正好 0.5 mm，照盖
        let (placed, _) = go(session, &picture_of(&wide), &pages(40), mm(20.0), None).unwrap();
        assert_eq!(placed.ids.len(), 40);
        session.undo().unwrap();

        // 失败的一概没留痕：版本只加了盖和撤销两下，对象一个没有，撤销栈是空的
        assert_eq!(session.version(), 2);
        for page in 0..60 {
            assert!(session.objects(page).unwrap().is_empty(), "第 {page} 页");
        }
        assert!(!session.can_undo());
        assert_eq!(session.history().entries.len(), 1);
    });
    // 失败的命令不进历史
    with_papers(3, |_, session| {
        let stamp = picture_of(&image);
        assert!(go(session, &stamp, &[0, 1], 1.0, None).is_err());
        assert_eq!(session.version(), 0);
        assert!(!session.can_undo() && session.history().entries.is_empty());
        assert_eq!(counts(session, 3), [0, 0, 0]);
    });
}

/// 宽度和 `top` 的范围检查留 0.01 pt 的余地：界面按 f64 把毫米换成 pt 再转成 f32 发过来，刚好 20 mm、100 mm
/// 不能被误拒；19.9 mm、100.1 mm 不行。
#[test]
fn width_and_top_limits_have_a_hundredth_of_a_point_of_slack() {
    let mm = |mm: f64| (mm * PT_PER_MM) as f32;
    assert!(check_seam_numbers(mm(SEAM_WIDTH_MIN_MM), None).is_ok());
    assert!(check_seam_numbers(mm(SEAM_WIDTH_MAX_MM), None).is_ok());
    // 差不到 0.01 pt 的也收，差得多的不收
    let min_pt = mm(SEAM_WIDTH_MIN_MM);
    let max_pt = mm(SEAM_WIDTH_MAX_MM);
    assert!(check_seam_numbers(min_pt - 0.009, None).is_ok());
    assert!(check_seam_numbers(max_pt + 0.009, None).is_ok());
    for (width, what) in [
        (min_pt - 0.02, "20 mm 再小一点"),
        (max_pt + 0.02, "100 mm 再大一点"),
        (mm(19.9), "19.9 mm"),
        (mm(100.1), "100.1 mm"),
    ] {
        let problem = check_seam_numbers(width, None).unwrap_err();
        assert_eq!(problem.key, "width", "{what}");
    }
    // top：0 和略小于 0（浮点误差）收，明显的负数不收
    assert!(check_seam_numbers(min_pt, Some(0.0)).is_ok());
    assert!(check_seam_numbers(min_pt, Some(-0.005)).is_ok());
    assert_eq!(
        check_seam_numbers(min_pt, Some(-0.02)).unwrap_err().key,
        "top"
    );

    // 真的盖：刚好 20 mm、刚好 100 mm 都能盖，页要放得下
    let image = stamp_image(false);
    with_pages(&[(400.0, 300.0), (400.0, 300.0)], |_, session| {
        for width in [mm(20.0), mm(100.0)] {
            let (placed, _) = go(session, &picture_of(&image), &[0, 1], width, Some(0.0)).unwrap();
            assert_eq!(placed.ids.len(), 2);
            session.undo().unwrap();
        }
        // 印章顶边贴着页面算出来的最低位置，浮点误差不到 0.01 pt 也收
        let width = mm(100.0);
        let height = f64::from(width) * f64::from(H) / f64::from(W);
        let top = (300.0 - height) as f32 + 0.004;
        go(session, &picture_of(&image), &[0, 1], width, Some(top)).unwrap();
    });
}

/// 分片是一个会话里新加的对象：移动、缩放、旋转、改不透明度之后还是分片（标记不丢），存盘重开也一样，
/// 撤销之后还在。
#[test]
fn moved_scaled_rotated_and_faded_strips_stay_strips() {
    let image = stamp_image(false);
    with_papers(3, |lib, session| {
        let placed = place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        let info_of = |session: &mut Session<'_>, page: usize| {
            seams_on(session, page)[0].image.clone().unwrap()
        };
        let before: Vec<_> = (0..3).map(|p| info_of(session, p).seam).collect();
        assert!(before.iter().all(Option::is_some));

        session
            .transform(&[placed.ids[0]], Matrix::translation(-7.0, 3.0))
            .unwrap();
        session
            .transform(&[placed.ids[1]], Matrix::scale(1.5, 1.5))
            .unwrap();
        let turn = 30.0_f32.to_radians();
        session
            .transform(
                &[placed.ids[2]],
                Matrix {
                    a: turn.cos(),
                    b: turn.sin(),
                    c: -turn.sin(),
                    d: turn.cos(),
                    e: 0.0,
                    f: 0.0,
                },
            )
            .unwrap();
        session
            .set_image_opacity(&[placed.ids[0], placed.ids[2]], 0.5)
            .unwrap();
        for (page, seam) in before.iter().enumerate() {
            let info = info_of(session, page);
            assert_eq!(&info.seam, seam, "第 {page} 页变换之后分片信息还在");
            assert_eq!(info.kind, ImageKind::Seal);
        }
        assert_eq!(info_of(session, 0).opacity, Some(0.5));
        assert_eq!(info_of(session, 1).opacity, Some(0.95));

        // 存盘重开：分片信息、不透明度都读得回来
        let saved = session.save_full().unwrap();
        let mut second = reopened(lib, saved.bytes);
        for (page, seam) in before.iter().enumerate() {
            let info = info_of(&mut second, page);
            assert_eq!(&info.seam, seam, "重开之后第 {page} 页");
            assert_eq!(info.opacity, info_of(session, page).opacity);
        }
        // 撤销变换和不透明度，分片信息还在
        for _ in 0..4 {
            session.undo().unwrap();
        }
        for (page, seam) in before.iter().enumerate() {
            assert_eq!(&info_of(session, page).seam, seam);
        }
    });
}

/// 标记里的 `GID`、`Part` 被改坏（别的软件写的、手工改过的文件）：不是合法的 `i/n`、组标识是空的、太长、
/// 不是 ASCII 的，都当作不是骑缝章；改回来就又是。
#[test]
fn malformed_seam_marks_are_not_strips() {
    let image = stamp_image(false);
    with_papers(2, |_, session| {
        let placed = place(session, &[0, 1], &image, SeamEdge::Right, None);
        let long = "a".repeat(65);
        let cases: [(&str, &str); 11] = [
            ("Part", "0/2"),
            ("Part", "3/2"),
            ("Part", "x/2"),
            ("Part", "1/x"),
            ("Part", "1"),
            ("Part", "1/"),
            ("Part", "-1/2"),
            ("Part", ""),
            ("GID", ""),
            ("GID", &long),
            ("GID", "组标识"),
        ];
        for (key, value) in cases {
            let original = {
                let page = session.page(0).unwrap();
                let object = page.object(0).unwrap();
                let original = object.mark_string("MagImage", key).unwrap();
                object
                    .set_mark_string(page.document(), "MagImage", key, value)
                    .unwrap();
                original
            };
            assert_eq!(
                session.objects(0).unwrap()[0].image.as_ref().unwrap().seam,
                None,
                "{key} = {value:?} 不是骑缝章"
            );
            {
                let page = session.page(0).unwrap();
                let object = page.object(0).unwrap();
                object
                    .set_mark_string(page.document(), "MagImage", key, &original)
                    .unwrap();
            }
            assert_eq!(
                session.objects(0).unwrap()[0]
                    .image
                    .as_ref()
                    .unwrap()
                    .seam
                    .as_ref()
                    .map(|part| part.group.as_str()),
                Some(placed.group.as_str()),
                "{key} 改回来又是骑缝章"
            );
        }
        // 普通的印章（不是分片）没有 `seam`，用 `withSeamGroup` 删也只删它自己
        let png = png_of(&image);
        let asset = ImageAsset::decode("plain.png", png).unwrap();
        let (plain, _) = session
            .place_image(0, ImageKind::Seal, asset, (5.0, 5.0))
            .unwrap();
        let summary = session
            .objects(0)
            .unwrap()
            .into_iter()
            .find(|o| o.id == plain)
            .unwrap();
        assert_eq!(summary.image.unwrap().seam, None);
        session.delete_with_seam_group(&[plain]).unwrap();
        assert_eq!(parts_on(session, 0).len(), 1);
        assert_eq!(parts_on(session, 1).len(), 1);
    });
}

/// 存盘重开：完整重写和增量保存，`seam` 还在、`group` 不变、`index` 和 `count` 不变，画面一样；重开之后
/// 只列出一页的对象，选一条带 `withSeamGroup` 删，别的页（没列过对象）上的分片也找得到、删干净；撤销全回来。
#[test]
fn strips_survive_save_and_reopen_and_are_found_without_listing_pages() {
    let image = stamp_image(true);
    for incremental in [false, true] {
        let pdf = pdf_with_pages(&["/MediaBox [0 0 100 60]"; 5]);
        with_pdf(pdf.clone(), |lib, session| {
            let placed = place(session, &[1, 2, 4], &image, SeamEdge::Left, None);
            let rendered: Vec<Bitmap> = (0..5).map(|p| render(session.document(), p)).collect();
            let saved = if incremental {
                let saved = session.save_incremental().unwrap();
                assert!(saved.bytes.starts_with(&pdf), "增量保存：原来的字节不动");
                saved
            } else {
                session.save_full().unwrap()
            };
            let mut second = reopened(lib, saved.bytes);
            for (page, bitmap) in rendered.iter().enumerate() {
                assert_eq!(
                    &render(second.document(), page),
                    bitmap,
                    "第 {page} 页画面一样"
                );
            }
            // 只列第 2 页（下标 1）的对象
            let listed = seams_on(&mut second, 1);
            assert_eq!(listed.len(), 1);
            let seam = listed[0].image.as_ref().unwrap().seam.clone().unwrap();
            assert_eq!(
                seam,
                SeamPart {
                    group: placed.group.clone(),
                    index: 1,
                    count: 3
                },
                "重开之后 group、index、count 不变"
            );
            assert!(!listed[0].added, "重开之后不是本次会话新加的");
            let change = second.delete_with_seam_group(&[listed[0].id]).unwrap();
            let removed: usize = change.pages.iter().map(|page| page.removed.len()).sum();
            assert_eq!(removed, 3, "三页上的分片都删了");
            assert_eq!(
                change.pages.iter().map(|p| p.page).collect::<Vec<_>>(),
                [1, 2, 4]
            );
            for page in 0..5 {
                assert!(seams_on(&mut second, page).is_empty(), "第 {page} 页");
                assert_blank(&render(second.document(), page), "删除之后");
            }
            assert_eq!(
                second.history().entries.last().unwrap().label,
                "删除骑缝章（3 片）"
            );
            // 撤销：三片都回来，画面和删之前一样
            second.undo().unwrap();
            for (page, bitmap) in rendered.iter().enumerate() {
                assert_eq!(
                    &render(second.document(), page),
                    bitmap,
                    "撤销之后第 {page} 页"
                );
            }
            assert_eq!(seams_on(&mut second, 4).len(), 1);
        });
    }
}

/// 找同一组的别的分片：登记里有的直接用，没有的才一页页扫，扫到凑够数就停，没有分片的页不分配编号。
#[test]
fn finding_the_group_scans_only_as_many_pages_as_it_needs() {
    let image = stamp_image(false);
    with_papers(20, |lib, session| {
        let placed = place(session, &[0, 3, 5], &image, SeamEdge::Right, None);
        // 这次会话里盖的：登记里都有，一页也不用扫
        session.delete_with_seam_group(&[placed.ids[1]]).unwrap();
        assert!(session.seams.scanned.is_empty());
        session.undo().unwrap();
        assert!(session.seams.scanned.is_empty());

        // 存盘重开：什么都没登记，从头扫，扫到第 6 页（下标 5）凑够三片就停
        let saved = session.save_full().unwrap();
        let mut second = reopened(lib, saved.bytes);
        let first = seams_on(&mut second, 3)[0].id;
        second.delete_with_seam_group(&[first]).unwrap();
        assert_eq!(
            second.seams.scanned.iter().copied().collect::<Vec<_>>(),
            [0, 1, 2, 3, 4, 5],
            "扫到凑够数为止"
        );
        for page in [1, 2, 4] {
            assert!(
                !second.ids.contains_key(&page),
                "第 {page} 页没有分片，不分配编号"
            );
        }
        for page in [0, 3, 5] {
            assert!(second.ids.contains_key(&page));
        }
        // 撤销之后再删一次不用再扫：登记里有了
        second.undo().unwrap();
        let scanned = second.seams.scanned.clone();
        let again = seams_on(&mut second, 0)[0].id;
        second.delete_with_seam_group(&[again]).unwrap();
        assert_eq!(second.seams.scanned, scanned);
    });
}

/// `withSeamGroup`：选一条删全部；同时选了别的对象；两组骑缝章只删选中的那一组；为假（`delete`）只删一条；
/// 不是分片的对象带着 `withSeamGroup` 照常删；撤销全回来，重做再全删；已经删掉的页上的分片不动。
#[test]
fn deleting_with_the_seam_group_removes_the_whole_group_in_one_step() {
    let image = stamp_image(false);
    with_papers(5, |_, session| {
        let (rule, _) = session
            .place_rule(1, (10.0, 5.0), (60.0, 5.0), 1.0)
            .unwrap();
        let a = place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        let b = place(session, &[1, 2, 3], &image, SeamEdge::Left, Some(20.0));
        let asset = ImageAsset::decode("plain.png", png_of(&image)).unwrap();
        let (plain, _) = session
            .place_image(4, ImageKind::Seal, asset, (5.0, 5.0))
            .unwrap();
        assert_eq!(counts(session, 5), [1, 3, 2, 1, 1]);
        let version = session.version();

        // 选中 a 在第 2 页的那一条：a 的三条都删，b 的、rule、plain 不动
        let change = session.delete_with_seam_group(&[a.ids[1]]).unwrap();
        assert_eq!(change.version, version + 1);
        assert_eq!(counts(session, 5), [0, 2, 1, 1, 1]);
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "删除骑缝章（3 片）"
        );
        let left_ids: Vec<ObjectId> = (1..4)
            .flat_map(|p| seams_on(session, p))
            .map(|o| o.id)
            .collect();
        assert_eq!(left_ids, [b.ids[0], b.ids[1], b.ids[2]], "b 的分片还在");

        // 撤销：a 的三条回到原来的编号
        session.undo().unwrap();
        assert_eq!(counts(session, 5), [1, 3, 2, 1, 1]);
        let back: Vec<ObjectId> = (0..3)
            .map(|p| {
                seams_on(session, p)
                    .into_iter()
                    .find(|o| a.ids.contains(&o.id))
                    .unwrap()
                    .id
            })
            .collect();
        assert_eq!(back, a.ids);
        session.redo().unwrap();
        assert_eq!(counts(session, 5), [0, 2, 1, 1, 1]);
        session.undo().unwrap();

        // 同时选了别的对象（rule）：a 的三条加 rule，一条命令，名字是“删除 4 个对象”
        let change = session.delete_with_seam_group(&[rule, a.ids[0]]).unwrap();
        assert_eq!(counts(session, 5), [0, 1, 1, 1, 1]);
        let removed: usize = change.pages.iter().map(|p| p.removed.len()).sum();
        assert_eq!(removed, 4);
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "删除 4 个对象"
        );
        session.undo().unwrap();

        // 选的是两组各一条：两组都删，rule、plain 不动
        session
            .delete_with_seam_group(&[a.ids[0], b.ids[2]])
            .unwrap();
        assert_eq!(counts(session, 5), [0, 1, 0, 0, 1]);
        session.undo().unwrap();

        // 为假（`delete`）：只删选中的一条
        session.delete(&[a.ids[1]]).unwrap();
        assert_eq!(counts(session, 5), [1, 2, 2, 1, 1]);
        session.undo().unwrap();

        // 选的不是分片：带着 withSeamGroup 也和 delete 一样
        session.delete_with_seam_group(&[plain]).unwrap();
        assert_eq!(counts(session, 5), [1, 3, 2, 1, 0]);
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "删除 1 个对象"
        );
        session.undo().unwrap();

        // 一片在已经删掉的页上：那一页现在不在文档里，那一片不动，别的两片照删
        session.delete_pages(&[1]).unwrap();
        session.delete_with_seam_group(&[a.ids[0]]).unwrap();
        assert_eq!(counts(session, 5), [0, 3, 1, 1, 1]);
        session.undo().unwrap();
        session.undo().unwrap();
        assert_eq!(
            counts(session, 5),
            [1, 3, 2, 1, 1],
            "删页、删分片都撤销之后全部回来"
        );

        // 一个对象也没选、选的对象不存在
        assert!(matches!(
            session.delete_with_seam_group(&[]),
            Err(EditError::NoTarget)
        ));
        assert!(matches!(
            session.delete_with_seam_group(&[ObjectId(999_999)]),
            Err(EditError::NoObject(_))
        ));
        assert_eq!(counts(session, 5), [1, 3, 2, 1, 1]);
    });
}

/// 重开之后的页要过保真校验才能改（和 `edit.delete` 一样）：骑缝章删的是好几页上的分片，有一页不能改，整条命令
/// 报错、一片也不删，文档、版本、撤销栈都不变。样本是把同一页导入两次得到的两页，它们共用一条内容流，
/// 重开之后这两页都不能改原有的对象；骑缝章当初盖在这样的页上没有问题（新对象只叠加），删才受限制。
/// 另一页能改、这一页不能改的情形一样：校验是对每一页各做一遍。
#[test]
fn deleting_a_group_follows_the_fidelity_rule_of_every_page_it_touches() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let sample = std::fs::read(corpus("shading-axial.pdf")).unwrap();
    let source = Document::load_bytes(&lib, sample, None).unwrap();
    let doc = Document::create(&lib).unwrap();
    // 一次导入两遍同一页：两页共用同一条内容流
    doc.import_pages(&source, &[0, 0]).unwrap();
    doc.import_page(&source, 0).unwrap();
    let mut first = Session::from_document(&lib, doc);
    place(
        &mut first,
        &[0, 1, 2],
        &stamp_image(false),
        SeamEdge::Right,
        Some(0.0),
    );
    let saved = first.save_full().unwrap();

    let mut second = reopened(&lib, saved.bytes);
    let verdicts: Vec<_> = (0..3).map(|p| second.check_fidelity(p).unwrap()).collect();
    println!("shading-axial.pdf 的三页重开之后的保真校验结论：{verdicts:?}");
    assert!(
        verdicts[0].is_some() && verdicts[1].is_some(),
        "共用内容流的两页不能改原有对象"
    );
    // 选的那一片在哪一页上都一样：有一页不能改，整条命令都不做
    for page in [0, 2] {
        let id = seams_on(&mut second, page)[0].id;
        let outcome = second.delete_with_seam_group(&[id]);
        assert!(
            matches!(outcome, Err(EditError::PageNotEditable { .. })),
            "选第 {} 页的那一片：{outcome:?}",
            page + 1
        );
        assert_eq!(second.version(), 0);
        assert!(!second.can_undo());
        for check in 0..3 {
            assert_eq!(seams_on(&mut second, check).len(), 1, "一片也没删");
        }
    }
}

/// 把盖了骑缝章的文档按序号批量生成：每一张的页面和模板页一模一样（分片照搬，不重新切），渲染出来每个像素都一样。
#[test]
fn batch_generation_copies_the_strips_to_every_sheet() {
    use crate::batch::{SerialBatch, generate};
    use crate::component::{ComponentKind, ComponentSpec, OwnedValue};

    let image = stamp_image(true);
    let page = (200.0_f32, 80.0_f32);
    with_pages(&[page; 3], |lib, session| {
        let serial = ComponentSpec {
            kind: ComponentKind::Serial,
            content: "NO. {n}/{N}".to_owned(),
            size: 10.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: [("pad".to_owned(), OwnedValue::Number(0.0))].into(),
        };
        session.place_component(0, &serial, (10.0, 70.0)).unwrap();
        place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        let template: Vec<Bitmap> = (0..3).map(|p| render(session.document(), p)).collect();
        let source = session.extract_pages(session.pages()).unwrap();
        let generated = generate(
            lib,
            source,
            SerialBatch {
                total: 4,
                start: 1,
                step: 1,
            },
            |_, _| true,
        )
        .unwrap();
        assert_eq!(generated.pages, 12);
        let out = Document::load_bytes(lib, generated.bytes, None).unwrap();
        for sheet in 0..4 {
            for (k, template_page) in template.iter().enumerate() {
                let bitmap = render(&out, sheet * 3 + k);
                // 分片所在的矩形和模板页一模一样
                let wanted = columns(3, k);
                let x0 = page.0 as u32 - (wanted.1 - wanted.0);
                let y0 = (page.1 as u32 - H) / 2;
                for y in y0..y0 + H {
                    for x in x0..page.0 as u32 {
                        assert_eq!(
                            bitmap.pixel(x, y),
                            template_page.pixel(x, y),
                            "第 {} 张第 {} 页 ({x}, {y})",
                            sheet + 1,
                            k + 1
                        );
                    }
                }
                assert_eq!(
                    strip_problems(&bitmap, (x0, y0), wanted, &image),
                    Vec::<String>::new()
                );
            }
        }
    });
}

/// 盖了骑缝章的文档按网格拆分、取出页面、存成模板（完整重写）都不出错：分片就是图像对象。
#[test]
fn split_and_extract_work_on_pages_with_strips() {
    use crate::split::{Grid, Margins, split};

    let image = stamp_image(false);
    with_papers(3, |lib, session| {
        place(session, &[0, 1, 2], &image, SeamEdge::Right, None);
        let bytes = session.extract_pages(&[0, 2]).unwrap();
        let extracted = Document::load_bytes(lib, bytes.clone(), None).unwrap();
        assert_eq!(extracted.page_count(), 2);
        assert_eq!(render(&extracted, 0), render(session.document(), 0));
        assert_eq!(render(&extracted, 1), render(session.document(), 2));
        let grid = Grid {
            cols: 2,
            rows: 1,
            margins: Margins::default(),
            label: None,
        };
        let split = split(lib, bytes, grid, |_, _| true).unwrap();
        assert_eq!(split.pages, 4);
        // 存成模板：完整重写，重开之后还是那几页、那几条
        let saved = session.save_full().unwrap();
        let mut again = reopened(lib, saved.bytes);
        assert_eq!(again.page_count(), 3);
        assert_eq!(seams_on(&mut again, 2).len(), 1);
    });
}

/// 带 EXIF 方向的 JPEG：像素先按方向转正，再切。宽高对调。
#[test]
fn exif_orientation_is_applied_before_cutting() {
    // 像素 64×32，EXIF 方向 6（顺时针转 90° 才是正的），转正之后是 32×64
    let jpeg = jpeg_of(&stamp_image(false));
    let with_exif = {
        // SOI 后面插一段 APP1：Exif\0\0 + 小端 TIFF 头 + 一个目录项（0x0112 方向，SHORT，值 6）
        let mut app1 =
            b"Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0".to_vec();
        let length = u16::try_from(app1.len() + 2).unwrap();
        let mut out = vec![0xff, 0xd8, 0xff, 0xe1];
        out.extend_from_slice(&length.to_be_bytes());
        out.append(&mut app1);
        out.extend_from_slice(&jpeg[2..]);
        out
    };
    let plain = SealPicture::decode("a.jpg", &jpeg).unwrap();
    assert_eq!((plain.width(), plain.height()), (W, H));
    let turned = SealPicture::decode("a.jpg", &with_exif).unwrap();
    assert_eq!((turned.width(), turned.height()), (H, W), "宽高对调");
    // 转正之后的图照样切、照样盖：32 列切两条，每条 16 列 64 行
    with_pages(&[(300.0, 300.0); 2], |_, session| {
        let (placed, _) = session
            .place_seam_seal(&[0, 1], &turned, SeamEdge::Right, 100.0, Some(0.0))
            .unwrap();
        let info = seams_on(session, 0)[0].image.clone().unwrap();
        assert_eq!((info.pixel_width, info.pixel_height), (H / 2, W));
        assert_eq!(placed.ids.len(), 2);
        let [_, _, width, height] = first_seam_box(session, 0);
        assert_near(width, 50.0, "两条各占一半宽");
        assert_near(height, 200.0, "高是宽的两倍");
    });
}

fn timed<T>(what: &str, f: impl FnOnce() -> T) -> T {
    let started = std::time::Instant::now();
    let value = f();
    println!("{what}：{:.0} ms", started.elapsed().as_secs_f64() * 1000.0);
    value
}

/// 量时间（不断言快慢，发布版才有意义）：
/// `cargo test --release -p magpdf-engine seam_timing -- --ignored --nocapture`。
/// 一、200 页 A4 一次盖完；二、三种 500 页的文档（见 `time_seam_lookup`），存盘重开，第 301 页起的 200 页上有骑缝章，
/// 选一条带 `withSeamGroup` 删：只找分片（从头扫页）要多久，再加上整条命令（含这 200 页的保真校验）多久。
#[test]
#[ignore = "只量时间"]
fn seam_timing() {
    let big = stamp_of(600, 600, true);
    let width = (100.0 * PT_PER_MM) as f32;
    with_pages(&[(595.0, 842.0); 200], |_, session| {
        let picture = SealPicture::decode("big.png", &png_of(&big)).unwrap();
        let pages: Vec<usize> = (0..200).collect();
        let (placed, _) = timed(
            "200 页一次盖完（600×600 像素的透明 PNG）",
            || {
                session
                    .place_seam_seal(&pages, &picture, SeamEdge::Right, width, Some(0.0))
                    .unwrap()
            },
        );
        assert_eq!(placed.ids.len(), 200);
        timed("撤销", || session.undo().unwrap());
        timed("重做", || session.redo().unwrap());
        let saved = timed("200 页的文档完整重写", || {
            session.save_full().unwrap()
        });
        println!("文件 {} 字节", saved.bytes.len());
    });

    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    // 600×300：整枚 100 mm 宽、50 mm 高，300×200 的色块页也放得下
    let picture = SealPicture::decode("wide.png", &png_of(&stamp_of(600, 300, true))).unwrap();

    // 三种 500 页的文档，页面一种比一种重：空白 A4；一页画着六个色块的（页能改，整条命令的保真校验也量得了）；
    // 提单样本（有字体和条码，页面最重，这份样本的页保真校验过不了，只量找分片）。
    // 都是一页一页导入：每页有自己的内容流和资源（一次导入几份同一页，它们会共用内容流，校验不让改）。
    let mut blank = Session::create(&lib).unwrap();
    for _ in 0..500 {
        blank.add_blank_page(595.0, 842.0).unwrap();
    }
    time_seam_lookup("500 页空白 A4", &lib, blank, &picture, width, true);
    for (name, full) in [
        ("color-devicergb.pdf", true),
        ("freight-bl-composite.pdf", false),
    ] {
        let source =
            Document::load_bytes(&lib, std::fs::read(corpus(name)).unwrap(), None).unwrap();
        let doc = Document::create(&lib).unwrap();
        for _ in 0..500 {
            doc.import_page(&source, 0).unwrap();
        }
        let session = Session::from_document(&lib, doc);
        time_seam_lookup(
            &format!("500 页 {name}"),
            &lib,
            session,
            &picture,
            width,
            full,
        );
    }
}

/// 500 页的文档，第 301 页起的 200 页上盖骑缝章，存盘重开：量只找分片（从头扫页，不做保真校验）要多久；
/// `full` 为真时再量整条 `withSeamGroup`（含这 200 页的保真校验，页得是能改的）。
fn time_seam_lookup<'lib>(
    what: &str,
    lib: &'lib Library,
    mut session: Session<'lib>,
    picture: &SealPicture,
    width: f32,
    full: bool,
) {
    println!("--- {what}");
    let pages: Vec<usize> = (300..500).collect();
    session
        .place_seam_seal(&pages, picture, SeamEdge::Right, width, Some(20.0))
        .unwrap();
    let saved = timed("文档完整重写", || session.save_full().unwrap());
    println!("文件 {} 字节", saved.bytes.len());

    // 重开之后登记是空的
    let mut second = reopened(lib, Arc::clone(&saved.bytes));
    let first = seams_on(&mut second, 400)[0].id;
    let group = second.seam_part_of(first).unwrap().unwrap().group;
    let groups = std::iter::once((group, 200)).collect();
    let members = timed(
        "只找同组分片（从头扫页，不做保真校验）",
        || second.seam_members(&groups).unwrap(),
    );
    println!(
        "找到 {} 片，扫了 {} 页",
        members.len(),
        second.seams.scanned.len()
    );
    if full {
        // 整条命令：另开一个会话，连这 200 页的保真校验一起
        let mut third = reopened(lib, saved.bytes);
        let first = seams_on(&mut third, 400)[0].id;
        let change = timed(
            "withSeamGroup 整条命令（含这 200 页的保真校验）",
            || third.delete_with_seam_group(&[first]).unwrap(),
        );
        assert_eq!(change.pages.len(), 200);
        timed("撤销", || third.undo().unwrap());
    }
}

/// 把渲染出来的页面存成 PNG 给人看、把存出来的 PDF 留下来看里面怎么存的（平时不跑）：
/// `MAGPDF_SEAM_DUMP=<目录> cargo test -p magpdf-engine dump_seam_pages -- --ignored --nocapture`。
/// 印章是一个红色的圆环加一颗实心点、几道斜线和横杠，切错了、颠倒了一眼就看得出来。
#[test]
#[ignore = "给人看的，要指定输出目录"]
fn dump_seam_pages() {
    let Some(dir) = std::env::var_os("MAGPDF_SEAM_DUMP") else {
        return;
    };
    let dir = PathBuf::from(dir);
    std::fs::create_dir_all(&dir).unwrap();
    let size = 240_u32;
    let stamp = RgbaImage::from_fn(size, size, |x, y| {
        let (dx, dy) = (f64::from(x) - 119.5, f64::from(y) - 119.5);
        let radius = dx.hypot(dy);
        let ring = (104.0..=116.0).contains(&radius);
        let dot = radius <= 18.0;
        let slash = radius < 96.0 && ((dx - dy).abs() < 3.0 || (dx + dy + 60.0).abs() < 3.0);
        let bar = dy.abs() < 5.0 && dx.abs() < 70.0 && dx.abs() > 30.0;
        if ring || dot || slash || bar {
            image::Rgba([205, 32, 36, 255])
        } else {
            image::Rgba([0, 0, 0, 0])
        }
    });
    // 同一枚印章垫上白底存成 JPEG；再来一张照片一样压不小的（噪点）JPEG，看最坏的情况
    let on_white = RgbaImage::from_fn(size, size, |x, y| {
        let p = stamp.get_pixel(x, y);
        if p[3] == 0 {
            image::Rgba([255, 255, 255, 255])
        } else {
            *p
        }
    });
    let mut seed = 12345_u32;
    let noise = RgbaImage::from_fn(600, 600, |_, _| {
        seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
        let [a, b, c, _] = seed.to_le_bytes();
        image::Rgba([a, b, c, 255])
    });
    let png = png_of(&stamp);
    let jpeg = jpeg_of(&on_white);
    let noisy = jpeg_of(&noise);
    println!(
        "印章 PNG {} 字节，白底 JPEG {} 字节，噪点 JPEG {} 字节",
        png.len(),
        jpeg.len(),
        noisy.len()
    );

    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    // 整枚印章 120 pt 宽：一个像素半个 pt，按 2 倍渲染正好一个像素对一个像素
    let (page_width, page_height) = (300.0_f32, 200.0_f32);
    let (pw, ph) = (600_u32, 400_u32);
    let build = |count: usize| {
        let mut session = Session::create(&lib).unwrap();
        for _ in 0..count {
            session.add_blank_page(page_width, page_height).unwrap();
        }
        session
    };
    let blank = build(5).save_full().unwrap().bytes.len();
    println!("5 页空白文档 {blank} 字节");
    for (name, bytes) in [("png", &png), ("jpeg", &jpeg), ("noisy-jpeg", &noisy)] {
        let mut session = build(5);
        let picture = SealPicture::decode(name, bytes).unwrap();
        session
            .place_seam_seal(
                &[0, 1, 2, 3, 4],
                &picture,
                SeamEdge::Right,
                120.0,
                Some(10.0),
            )
            .unwrap();
        let saved = session.save_full().unwrap();
        println!(
            "{name}：{}×{} 像素切 5 条存进 5 页，完整重写 {} 字节（比空文档多 {}）",
            picture.width(),
            picture.height(),
            saved.bytes.len(),
            saved.bytes.len() - blank
        );
        std::fs::write(
            dir.join(format!("sr-seam-{name}.pdf")),
            saved.bytes.as_slice(),
        )
        .unwrap();
    }

    for (name, edge, count) in [
        ("right-5", SeamEdge::Right, 5_usize),
        ("left-5", SeamEdge::Left, 5),
        ("right-3", SeamEdge::Right, 3),
    ] {
        let mut session = build(count);
        // 每页画几道线当作正文，印章叠在上面看得出正片叠底
        for page in 0..count {
            for line in 0..9_u8 {
                let y = 20.0 + 20.0 * f32::from(line);
                session
                    .place_rule(page, (20.0, y), (280.0, y), 1.0)
                    .unwrap();
            }
        }
        let pages: Vec<usize> = (0..count).collect();
        let picture = SealPicture::decode("seal.png", &png).unwrap();
        session
            .place_seam_seal(&pages, &picture, edge, 120.0, None)
            .unwrap();
        let options = RenderOptions {
            scale: 2.0,
            ..Default::default()
        };
        let bitmaps: Vec<Bitmap> = (0..count)
            .map(|page| {
                session
                    .document()
                    .page(page)
                    .unwrap()
                    .render(options)
                    .unwrap()
            })
            .collect();
        // 一、各页并排
        let gap = 10;
        let mut sheet = RgbaImage::from_pixel(
            pw * count as u32 + gap * (count as u32 - 1),
            ph,
            image::Rgba([120, 120, 120, 255]),
        );
        for (k, bitmap) in bitmaps.iter().enumerate() {
            let x0 = k as u32 * (pw + gap);
            for y in 0..ph {
                for x in 0..pw {
                    let [b, g, r, _] = bitmap.pixel(x, y);
                    sheet.put_pixel(x0 + x, y, image::Rgba([r, g, b, 255]));
                }
            }
        }
        sheet
            .save(dir.join(format!("sr-seam-pages-{name}.png")))
            .unwrap();
        // 二、各页的条按在印章里的位置拼起来：露出完整的印章
        let edge_at = |i: usize| (i as f64 * f64::from(size) / count as f64).round() as u32;
        let widths: Vec<u32> = (0..count)
            .map(|k| {
                let strip = strip_of(edge, k, count);
                edge_at(strip + 1) - edge_at(strip)
            })
            .collect();
        let total: u32 = widths.iter().sum();
        let mut stacked = RgbaImage::from_pixel(total + 40, ph, image::Rgba([255, 255, 255, 255]));
        let mut x_out = 20;
        for strip in 0..count {
            let k = strip_of(edge, strip, count);
            let w = widths[k];
            let x_in = match edge {
                SeamEdge::Right => pw - w,
                SeamEdge::Left => 0,
            };
            for y in 0..ph {
                for x in 0..w {
                    let [b, g, r, _] = bitmaps[k].pixel(x_in + x, y);
                    stacked.put_pixel(x_out + x, y, image::Rgba([r, g, b, 255]));
                }
            }
            x_out += w;
        }
        stacked
            .save(dir.join(format!("sr-seam-assembled-{name}.png")))
            .unwrap();
    }
}
