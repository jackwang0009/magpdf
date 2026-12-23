use pdfium_sys::{
    Bitmap, ClipPoint, Document, Library, Matrix, ObjectKind, PageGeometry, Rect, RenderOptions,
};

use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::PdfObject;

use super::*;
use crate::edit::{EditError, ObjectSummary, Session};
use crate::image_component::ImageAsset;

thread_local! {
    /// 让改完的核对说“不一样”：正常不会不过，要靠它测没过的时候有没有换回去。每个测试一个线程，互不影响。
    pub(super) static FAIL_CHECK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

const PAGE: Rect = Rect {
    left: 0.0,
    bottom: 0.0,
    right: 200.0,
    top: 300.0,
};

fn display(rotation: i32) -> Matrix {
    let (width, height) = if rotation % 2 == 0 {
        (200.0, 300.0)
    } else {
        (300.0, 200.0)
    };
    PageGeometry {
        index: 0,
        width,
        height,
        rotation,
        bounds: Some(PAGE),
    }
    .display_matrix()
    .unwrap()
}

/// 画面坐标 (s, t) 到显示坐标：左上角在 (60, 40)、宽 80 高 40，整块绕左上角顺时针转 `degrees`。
fn placed(degrees: f32) -> Matrix {
    let (sin, cos) = degrees.to_radians().sin_cos();
    Matrix {
        a: 80.0 * cos,
        b: 80.0 * sin,
        c: -40.0 * sin,
        d: 40.0 * cos,
        e: 60.0,
        f: 40.0,
    }
}

/// 图的矩阵：按 `view` 正着看时，画面摆在 [`placed`] 的地方。
fn image_matrix(view: View, rotation: i32, degrees: f32) -> Matrix {
    let unit_to_display = concat(placed(degrees), view.to_view());
    concat(display(rotation).inverse().unwrap(), unit_to_display)
}

fn close(a: f32, b: f32) -> bool {
    (a - b).abs() < 1e-3
}

#[test]
fn upright_view_is_found_for_every_orientation_page_rotation_and_small_skew() {
    for view in View::ALL {
        for rotation in 0..4 {
            for degrees in [-44.0, -10.0, 0.0, 3.0, 10.0, 44.0] {
                let matrix = image_matrix(view, rotation, degrees);
                let found = View::upright(matrix, display(rotation));
                assert_eq!(found, view, "{view:?} 页面 {rotation} 歪 {degrees}°");
                let size = found.size(matrix);
                assert!(close(size[0], 80.0) && close(size[1], 40.0), "{size:?}");
            }
        }
    }
}

#[test]
fn an_image_drawn_as_usual_is_upright_as_it_is() {
    // 页面上没转、没翻的图：[w 0 0 h x y]，画面第一行是图的第一行
    let matrix = Matrix {
        a: 80.0,
        b: 0.0,
        c: 0.0,
        d: 40.0,
        e: 10.0,
        f: 20.0,
    };
    let view = View::upright(matrix, display(0));
    assert_eq!(view, View::new(false, false, true));
    let unit = view.unit_rect([0.25, 0.0, 1.0, 0.5]);
    assert_eq!(
        unit,
        UnitRect {
            u0: 0.25,
            v0: 0.5,
            u1: 1.0,
            v1: 1.0
        }
    );
    // 倒着存、用矩阵翻回来的图：看起来一样正
    let flipped = Matrix {
        d: -40.0,
        f: 60.0,
        ..matrix
    };
    let view = View::upright(flipped, display(0));
    assert_eq!(view, View::new(false, false, false));
    assert_eq!(view.unit_rect([0.25, 0.0, 1.0, 0.5]).v1, 0.5);
}

#[test]
fn view_and_unit_rectangles_convert_both_ways() {
    let rect = [0.125, 0.25, 0.5, 0.875];
    for view in View::ALL {
        let back = view.view_rect(view.unit_rect(rect));
        assert!((0..4).all(|i| close(back[i], rect[i])), "{view:?} {back:?}");
    }
}

/// `points` 连成的一条路径，最后画回起点。
fn closed(points: &[(f32, f32)], matrix: Matrix) -> Vec<ClipPoint> {
    points
        .iter()
        .chain(&points[..1])
        .enumerate()
        .map(|(i, &(u, v))| {
            let (x, y) = matrix.apply(u, v);
            ClipPoint {
                x,
                y,
                starts: i == 0,
                curve: false,
            }
        })
        .collect()
}

#[test]
fn a_rectangle_along_the_image_edges_is_a_crop() {
    // 转了 30° 的图
    let matrix = image_matrix(View::new(false, false, true), 1, 30.0);
    let to_unit = matrix.inverse().unwrap();
    let tolerance = unit_tolerance(matrix);
    let rect = UnitRect {
        u0: 0.2,
        v0: -0.5,
        u1: 0.7,
        v1: 0.9,
    };
    let corners = [(0.2, -0.5), (0.7, -0.5), (0.7, 0.9), (0.2, 0.9)];
    let Clip::Rect(found) = classify(&[closed(&corners, matrix)], to_unit, tolerance) else {
        panic!("应认作裁剪");
    };
    assert!(
        close(found.u0, rect.u0)
            && close(found.v0, rect.v0)
            && close(found.u1, rect.u1)
            && close(found.v1, rect.v1),
        "{found:?}"
    );
    // 伸到图外面的部分看不见
    let visible = Clip::Rect(found).visible();
    assert!(close(visible.v0, 0.0) && close(visible.v1, 0.9));
    assert!(Clip::Rect(found).cropped(tolerance));
    assert!(!Clip::Rect(UnitRect::FULL.grown((0.1, 0.1))).cropped(tolerance));
}

#[test]
fn other_shapes_are_not_crops() {
    let matrix = image_matrix(View::new(false, false, true), 0, 0.0);
    let to_unit = matrix.inverse().unwrap();
    let tolerance = unit_tolerance(matrix);
    let square = closed(&[(0.1, 0.1), (0.9, 0.1), (0.9, 0.9), (0.1, 0.9)], matrix);
    let diamond = closed(&[(0.5, 0.0), (1.0, 0.5), (0.5, 1.0), (0.0, 0.5)], matrix);
    let triangle = closed(&[(0.0, 0.0), (1.0, 0.0), (0.5, 0.5)], matrix);
    let bowtie = closed(&[(0.0, 0.0), (1.0, 1.0), (1.0, 0.0), (0.0, 1.0)], matrix);
    let mut curved = square.clone();
    curved[2].curve = true;
    let mut two_parts = square.clone();
    two_parts.extend(square.clone());
    for paths in [
        vec![diamond.clone()],
        vec![triangle.clone()],
        vec![bowtie],
        vec![curved],
        vec![two_parts],
        vec![square.clone(), square.clone()],
    ] {
        assert!(
            matches!(classify(&paths, to_unit, tolerance), Clip::Other(_)),
            "{paths:?}"
        );
    }
    // 看得见的范围按点估，几条交起来
    let Clip::Other(visible) = classify(&[triangle, square], to_unit, tolerance) else {
        panic!("两条路径是别的形状");
    };
    assert!(
        close(visible.u0, 0.1) && close(visible.u1, 0.9) && close(visible.v1, 0.5),
        "{visible:?}"
    );
    assert_eq!(classify(&[], to_unit, tolerance), Clip::None);
}

#[test]
fn the_new_picture_fits_the_visible_box() {
    // 整张图 200×100 pt，露出左半（100×100）
    let fit = fit_inside([0.0, 0.0, 0.5, 1.0], [200.0, 100.0], (2.0, 1.0));
    // 放下 100×50，居中
    assert!(
        close(fit[0], 0.0) && close(fit[2], 0.5) && close(fit[1], 0.25) && close(fit[3], 0.75),
        "{fit:?}"
    );
    let tall = fit_inside([0.0, 0.0, 1.0, 1.0], [200.0, 100.0], (1.0, 4.0));
    assert!(close(tall[2] - tall[0], 0.125) && close(tall[3] - tall[1], 1.0));
}

#[test]
fn preview_is_limited_and_never_denser_than_the_picture() {
    assert_eq!(preview_size([100.0, 100.0], (100, 100), false), (100, 100));
    assert_eq!(
        preview_size([400.0, 200.0], (8000, 4000), false),
        (1200, 600)
    );
    // 换了轴：u 方向的像素画在高上
    assert_eq!(preview_size([50.0, 100.0], (400, 200), true), (200, 400));
}

// ---------------------------------------------------------------------------------------------
// 下面是在会话里做的：裁剪、替换、预览、核对。

/// 一份单页 PDF：页面 200×200 pt，`page` 是页面字典里另外的条目（比如 `/Rotate 90`），`resources` 是资源字典
/// 里面的内容，`objects` 从 4 号起编号（资源里按这个号引用），`contents` 是几条内容流。
pub(super) fn pdf(page: &str, resources: &str, objects: &[Vec<u8>], contents: &[&str]) -> Vec<u8> {
    let first_stream = 4 + objects.len();
    let streams: Vec<String> = (0..contents.len())
        .map(|i| format!("{} 0 R", first_stream + i))
        .collect();
    let mut all = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents [{}] \
             /Resources << {resources} >> {page} >>",
            streams.join(" ")
        )
        .into_bytes(),
    ];
    all.extend_from_slice(objects);
    all.extend(
        contents
            .iter()
            .map(|content| stream("", content.as_bytes())),
    );
    build_pdf(&all)
}

/// 对象依次编号 1、2……，第一个是目录。
pub(super) fn build_pdf(all: &[Vec<u8>]) -> Vec<u8> {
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

pub(super) fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut object = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    object.extend_from_slice(data);
    object.extend_from_slice(b"\nendstream");
    object
}

pub(super) fn hex(data: &[u8]) -> String {
    data.iter().map(|byte| format!("{byte:02X}")).collect()
}

/// 图像 XObject，像素按 ASCIIHex 写：存盘时 PDFium 原样带着，在字节里找得到。
pub(super) fn image(dict: &str, data: &[u8]) -> Vec<u8> {
    stream(
        &format!("/Type /XObject /Subtype /Image {dict} /Filter /ASCIIHexDecode"),
        format!("{}>", hex(data)).as_bytes(),
    )
}

const RED: [u8; 3] = [230, 20, 20];
const GREEN: [u8; 3] = [20, 200, 20];
const BLUE: [u8; 3] = [20, 20, 230];
const BLACK: [u8; 3] = [10, 10, 10];

/// 100×100 的图：左上红、右上绿、左下蓝、右下黑，每一格里带一点变化（裁错、翻错都看得出来）。
pub(super) fn quadrant_pixels() -> Vec<u8> {
    (0..100u8)
        .flat_map(|y| {
            (0..100u8).flat_map(move |x| {
                let mut color = match (x < 50, y < 50) {
                    (true, true) => RED,
                    (false, true) => GREEN,
                    (true, false) => BLUE,
                    (false, false) => BLACK,
                };
                color[0] = color[0].saturating_add(x / 8);
                color[1] = color[1].saturating_add(y / 8);
                color
            })
        })
        .collect()
}

pub(super) fn quadrants() -> Vec<u8> {
    image(
        "/Width 100 /Height 100 /ColorSpace /DeviceRGB /BitsPerComponent 8",
        &quadrant_pixels(),
    )
}

/// 左下角在 (50, 50)、100 pt 见方的图，一个像素 1 pt。
pub(super) const PLACED: &str = "q 100 0 0 100 50 50 cm /Im0 Do Q";
pub(super) const XOBJECT: &str = "/XObject << /Im0 4 0 R >>";

fn simple() -> Vec<u8> {
    pdf("", XOBJECT, &[quadrants()], &[PLACED])
}

pub(super) fn with_session(bytes: Vec<u8>, f: impl FnOnce(&Library, &mut Session<'_>)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    let doc = Document::load_bytes(&lib, bytes, None).unwrap();
    let mut session = Session::from_document(&lib, doc);
    f(&lib, &mut session);
}

fn render(page: &pdfium_sys::Page<'_>) -> Bitmap {
    page.render(RenderOptions::dpi(72.0)).unwrap()
}

/// 编辑器里看到的画面。
pub(super) fn live(session: &mut Session<'_>) -> Bitmap {
    render(&session.page(0).unwrap())
}

/// 存盘再打开看到的画面。
fn reopened(lib: &Library, session: &Session<'_>) -> Bitmap {
    let saved = session.save_full().unwrap();
    let doc = Document::load_shared(lib, saved.bytes, None).unwrap();
    render(&doc.page(0).unwrap())
}

pub(super) fn summary(session: &mut Session<'_>, z: usize) -> ObjectSummary {
    session.objects(0).unwrap().swap_remove(z)
}

fn assert_bounds(bounds: Option<Rect>, expected: [f32; 4]) {
    let b = bounds.expect("有包围盒");
    let got = [b.left, b.bottom, b.right, b.top];
    assert!(
        (0..4).all(|i| (got[i] - expected[i]).abs() < 0.05),
        "{got:?} 应为 {expected:?}"
    );
}

fn assert_rect(rect: [f32; 4], expected: [f32; 4]) {
    assert!(
        (0..4).all(|i| (rect[i] - expected[i]).abs() < 1e-3),
        "{rect:?} 应为 {expected:?}"
    );
}

/// `after` 里，`keep`（位图坐标）以内和 `before` 一样，`area` 以内、`keep` 以外是白的，别处也和 `before` 一样。
#[track_caller]
fn assert_cut(before: &Bitmap, after: &Bitmap, area: [u32; 4], keep: [u32; 4]) {
    let within = |r: [u32; 4], x, y| x >= r[0] && x < r[2] && y >= r[1] && y < r[3];
    let mut wrong = Vec::new();
    for y in 0..before.height() {
        for x in 0..before.width() {
            let expected = if within(area, x, y) && !within(keep, x, y) {
                [255, 255, 255, 255]
            } else {
                before.pixel(x, y)
            };
            let got = after.pixel(x, y);
            if (0..3).any(|i| got[i].abs_diff(expected[i]) > 2) {
                wrong.push((x, y, got, expected));
            }
        }
    }
    assert!(
        wrong.is_empty(),
        "{} 个像素不对，比如 {:?}",
        wrong.len(),
        wrong.first()
    );
}

#[test]
fn a_placed_image_is_cropped_changed_and_restored() {
    with_session(simple(), |lib, session| {
        let original = live(session);
        let id = summary(session, 0).id;
        // 露出左下四分之一加右下（画面坐标：左 0、上 0.5、右 1、下 1）
        session.crop_image(id, Some([0.0, 0.5, 1.0, 1.0])).unwrap();
        let object = summary(session, 0);
        assert!(object.cropped);
        assert_bounds(object.bounds, [50.0, 50.0, 150.0, 100.0]);
        // 位图：图占 x 50–150、y 50–150，下半在 100–150
        assert_cut(
            &original,
            &live(session),
            [50, 50, 150, 150],
            [50, 100, 150, 150],
        );
        assert_cut(
            &original,
            &reopened(lib, session),
            [50, 50, 150, 150],
            [50, 100, 150, 150],
        );

        let view = session.image_crop(id).unwrap();
        assert_rect(view.rect, [0.0, 0.5, 1.0, 1.0]);
        assert_rect(
            [view.size_pt[0], view.size_pt[1], 0.0, 0.0],
            [100.0, 100.0, 0.0, 0.0],
        );
        assert_eq!((view.bitmap.width(), view.bitmap.height()), (100, 100));
        // 预览是整张图：四角颜色
        for (x, y, color) in [(5, 5, RED), (95, 5, GREEN), (5, 95, BLUE), (95, 95, BLACK)] {
            let [b, g, r, a] = view.bitmap.pixel(x, y);
            assert_eq!(a, 255);
            assert!(
                r.abs_diff(color[0]) < 20 && g.abs_diff(color[1]) < 20 && b.abs_diff(color[2]) < 3
            );
        }

        // 和现在一样：什么也不做
        let version = session.version();
        let change = session.crop_image(id, Some([0.0, 0.5, 1.0, 1.0])).unwrap();
        assert_eq!((change.version, session.version()), (version, version));

        // 存盘重开，裁剪还在、读得回来
        let saved = session.save_full().unwrap();
        let doc = Document::load_shared(lib, saved.bytes, None).unwrap();
        let mut again = Session::from_document(lib, doc);
        let reread = summary(&mut again, 0);
        assert!(reread.cropped);
        assert_rect(
            again.image_crop(reread.id).unwrap().rect,
            [0.0, 0.5, 1.0, 1.0],
        );

        // 改裁剪：右上四分之一
        session.crop_image(id, Some([0.5, 0.0, 1.0, 0.5])).unwrap();
        assert_bounds(summary(session, 0).bounds, [100.0, 100.0, 150.0, 150.0]);
        assert_cut(
            &original,
            &live(session),
            [50, 50, 150, 150],
            [100, 50, 150, 100],
        );
        assert_cut(
            &original,
            &reopened(lib, session),
            [50, 50, 150, 150],
            [100, 50, 150, 100],
        );

        // 恢复整张图
        session.crop_image(id, None).unwrap();
        let object = summary(session, 0);
        assert!(!object.cropped);
        assert_bounds(object.bounds, [50.0, 50.0, 150.0, 150.0]);
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
        assert_eq!(
            session.crop_image(id, None).unwrap().version,
            session.version()
        );

        // 恢复以后再裁一次（内存里的剪切还在，重新解析的那份已经去掉了）
        let version = session.version();
        session.crop_image(id, Some([0.0, 0.0, 0.5, 0.5])).unwrap();
        assert_bounds(summary(session, 0).bounds, [50.0, 100.0, 100.0, 150.0]);
        assert_cut(
            &original,
            &live(session),
            [50, 50, 150, 150],
            [50, 50, 100, 100],
        );
        assert_cut(
            &original,
            &reopened(lib, session),
            [50, 50, 150, 150],
            [50, 50, 100, 100],
        );
        session.undo().unwrap();
        assert!(session.version() > version);

        // 一步一步撤销回去
        for keep in [[100, 50, 150, 100], [50, 100, 150, 150]] {
            session.undo().unwrap();
            assert_cut(&original, &live(session), [50, 50, 150, 150], keep);
        }
        session.undo().unwrap();
        assert!(!summary(session, 0).cropped);
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
        assert!(!session.can_undo());
    });
}

#[test]
fn the_view_follows_how_the_image_looks_on_a_turned_page_with_a_flipped_image() {
    // 页面显示时顺时针转 90°；图倒着存、用矩阵翻回来（别的软件常见的写法），再转 180°
    let content = "q -100 0 0 -100 150 150 cm 1 0 0 -1 0 1 cm /Im0 Do Q";
    let bytes = pdf("/Rotate 90", XOBJECT, &[quadrants()], &[content]);
    with_session(bytes, |lib, session| {
        let original = live(session);
        let id = summary(session, 0).id;
        let view = session.image_crop(id).unwrap();
        assert_rect(view.rect, [0.0, 0.0, 1.0, 1.0]);
        // 预览图和页面上看到的一样：图占页面显示坐标 50–150
        let scale = 100.0 / view.bitmap.width() as f32;
        for (x, y) in [(10, 10), (90, 10), (10, 90), (90, 90), (30, 70)] {
            let [b, g, r, _] = view.bitmap.pixel(x, y);
            let on_page = original.pixel(
                50 + (x as f32 * scale) as u32,
                50 + (y as f32 * scale) as u32,
            );
            assert!(
                [b, g, r]
                    .iter()
                    .zip(on_page)
                    .all(|(&a, b)| a.abs_diff(b) <= 12),
                "({x}, {y})：预览 {:?}，页面 {on_page:?}",
                [b, g, r]
            );
        }
        // 露出画面的左上四分之一：页面上看到的左上四分之一
        session.crop_image(id, Some([0.0, 0.0, 0.5, 0.5])).unwrap();
        assert_cut(
            &original,
            &live(session),
            [50, 50, 150, 150],
            [50, 50, 100, 100],
        );
        assert_cut(
            &original,
            &reopened(lib, session),
            [50, 50, 150, 150],
            [50, 50, 100, 100],
        );
        assert_rect(session.image_crop(id).unwrap().rect, [0.0, 0.0, 0.5, 0.5]);
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
    });
}

#[test]
fn an_image_between_two_streams_stays_in_its_place() {
    let bytes = pdf(
        "",
        XOBJECT,
        &[quadrants()],
        &[
            "1 0.5 0 rg 0 0 80 80 re f",
            PLACED,
            "0 1 1 rg 90 90 60 20 re f",
        ],
    );
    with_session(bytes, |lib, session| {
        let original = live(session);
        let id = summary(session, 1).id;
        session
            .crop_image(id, Some([0.0, 0.0, 0.75, 0.75]))
            .unwrap();
        let kinds: Vec<ObjectKind> = session.objects(0).unwrap().iter().map(|o| o.kind).collect();
        assert_eq!(
            kinds,
            [ObjectKind::Path, ObjectKind::Image, ObjectKind::Path]
        );
        for picture in [live(session), reopened(lib, session)] {
            // 上面的青条照旧盖着图，下面的橙块照旧露着
            assert_eq!(picture.pixel(100, 100), original.pixel(100, 100));
            assert_eq!(picture.pixel(10, 190), original.pixel(10, 190));
            assert_eq!(picture.pixel(60, 60), original.pixel(60, 60));
            assert_eq!(picture.pixel(140, 140), [255, 255, 255, 255]);
        }
        session.undo().unwrap();
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
    });
}

#[test]
fn what_cannot_be_done_is_refused_and_nothing_changes() {
    // 圆形剪切
    let circle = "q 100 50 m 128 50 150 72 150 100 c 150 128 128 150 100 150 c 72 150 50 128 50 100 c \
                  50 72 72 50 100 50 c W n q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    // 图下面有当剪切用的文字，挪剪切会丢掉它（同 `clip_tests.rs` 的 `clipped_by_text`）
    let text = "q BT /F1 120 Tf 7 Tr 40 60 Td (HI) Tj ET q 100 0 0 100 50 50 cm /Im0 Do Q Q";
    let seam = "/MagImage << /name (s.png) /kind (seal) /GID (abc) /Part (1/2) >> BDC \
                q 100 0 0 100 50 50 cm /Im0 Do Q EMC";
    let font = "/XObject << /Im0 4 0 R >> /Font << /F1 5 0 R >>";
    let helvetica = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>".to_vec();
    for (content, crop, replace) in [
        (circle, "这张图已经被别的形状剪切，不能再裁剪", None),
        (
            text,
            "这张图已经被别的形状剪切，不能再裁剪",
            Some("替换后外观会变，不能替换这张图"),
        ),
        (
            seam,
            "骑缝章的分片不能单独裁剪",
            Some("骑缝章的分片不能单独替换"),
        ),
        (
            "1 0 0 rg 0 0 50 50 re f",
            "请选择一张图片",
            Some("请选择一张图片"),
        ),
    ] {
        let bytes = pdf("", font, &[quadrants(), helvetica.clone()], &[content]);
        with_session(bytes, |lib, session| {
            let id = session.objects(0).unwrap().last().unwrap().id;
            let before = session.save_full().unwrap().bytes;
            let mut results = vec![
                (
                    session
                        .crop_image(id, Some([0.0, 0.0, 0.5, 0.5]))
                        .map(|_| ()),
                    crop,
                ),
                (session.image_crop(id).map(|_| ()), crop),
            ];
            if let Some(replace) = replace {
                let result = session.replace_image(id, wide(MAGENTA)).map(|_| ());
                results.push((result, replace));
            }
            for (result, message) in results {
                let error = result.unwrap_err();
                assert!(
                    matches!(&error, EditError::Argument(m) if m == message),
                    "{content}: {error}"
                );
            }
            assert_eq!(session.version(), 0);
            assert!(!session.can_undo());
            let after = session.save_full().unwrap().bytes;
            assert_eq!(reopen_bytes(lib, after), reopen_bytes(lib, before));
        });
    }
}

#[test]
fn images_on_an_overlay_only_page_are_left_alone() {
    // 两页共用一条内容流：保真校验不过
    let page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R \
                 /Resources << /XObject << /Im0 6 0 R >> >> >>"
        .to_vec();
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page.clone(),
        page,
        stream("", PLACED.as_bytes()),
        quadrants(),
    ];
    with_session(build_pdf(&objects), |_, session| {
        let id = summary(session, 0).id;
        for result in [
            session
                .crop_image(id, Some([0.0, 0.0, 0.5, 0.5]))
                .map(|_| ()),
            session.image_crop(id).map(|_| ()),
            session.replace_image(id, wide(MAGENTA)).map(|_| ()),
        ] {
            assert!(matches!(
                result,
                Err(EditError::PageNotEditable { page: 0, .. })
            ));
        }
        assert_eq!(session.version(), 0);
    });
}

fn reopen_bytes(lib: &Library, bytes: std::sync::Arc<Vec<u8>>) -> Bitmap {
    render(
        &Document::load_shared(lib, bytes, None)
            .unwrap()
            .page(0)
            .unwrap(),
    )
}

#[test]
fn a_crop_must_keep_a_millimetre() {
    with_session(simple(), |_, session| {
        let id = summary(session, 0).id;
        // 100 pt 宽的图，1 mm 是 0.028
        for rect in [
            [0.0, 0.0, 0.02, 1.0],
            [0.5, 0.5, 0.5, 0.9],
            [0.9, 0.0, 0.1, 1.0],
        ] {
            let error = session.crop_image(id, Some(rect)).unwrap_err();
            assert!(matches!(error, EditError::Argument(_)), "{rect:?}: {error}");
        }
        assert_eq!(session.version(), 0);
        // 超出 0–1 的夹回去
        session
            .crop_image(id, Some([-1.0, -1.0, 0.03, 2.0]))
            .unwrap();
        assert_rect(session.image_crop(id).unwrap().rect, [0.0, 0.0, 0.03, 1.0]);
    });
}

fn png(width: u32, height: u32, pixel: impl Fn(u32, u32) -> [u8; 4]) -> ImageAsset {
    let buffer = image::RgbaImage::from_fn(width, height, |x, y| image::Rgba(pixel(x, y)));
    let mut bytes = std::io::Cursor::new(Vec::new());
    buffer
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    ImageAsset::decode("换上的.png", bytes.into_inner()).unwrap()
}

/// 200×100 的纯色图。
fn wide(color: [u8; 4]) -> ImageAsset {
    png(200, 100, move |_, _| color)
}

const MAGENTA: [u8; 4] = [255, 0, 255, 255];
/// 位图里的洋红（BGRA）。
const MAGENTA_SEEN: [u8; 4] = [255, 0, 255, 255];

/// 原图像素在存出来的文件里还找得到几份。
fn copies_of_original(session: &Session<'_>) -> usize {
    let saved = session.save_full().unwrap();
    assert!(saved.compacted, "完整重写要去掉没有引用的对象");
    // 整张图的数据当针：开头几行彼此一样
    let needle = hex(&quadrant_pixels());
    saved
        .bytes
        .windows(needle.len())
        .filter(|window| *window == needle.as_bytes())
        .count()
}

#[test]
fn a_replaced_image_fits_the_box_and_the_old_one_leaves_the_file() {
    with_session(simple(), |lib, session| {
        let original = live(session);
        assert_eq!(copies_of_original(session), 1);
        let id = summary(session, 0).id;
        session.replace_image(id, wide(MAGENTA)).unwrap();
        let object = summary(session, 0);
        // 放在原来的框里：宽 100、高 50，居中
        assert_bounds(object.bounds, [50.0, 75.0, 150.0, 125.0]);
        let info = object.image.unwrap();
        assert_eq!(info.name, "换上的.png");
        assert_eq!(info.kind, ImageKind::Image);
        assert_eq!((info.pixel_width, info.pixel_height), (200, 100));
        for picture in [live(session), reopened(lib, session)] {
            assert_eq!(picture.pixel(100, 100), MAGENTA_SEEN);
            assert_eq!(picture.pixel(100, 60), [255, 255, 255, 255]);
        }
        assert_eq!(copies_of_original(session), 0, "换下来的原图不在文件里");
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
        assert!(summary(session, 0).image.is_none());
        session.redo().unwrap();
        assert_eq!(live(session).pixel(100, 100), MAGENTA_SEEN);
        assert_eq!(copies_of_original(session), 0);
    });
}

#[test]
fn a_cropped_image_is_replaced_inside_what_was_visible() {
    with_session(simple(), |lib, session| {
        let id = summary(session, 0).id;
        session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
        assert_eq!(copies_of_original(session), 1, "裁剪不多存一份");
        session
            .replace_image(id, png(10, 10, |_, _| MAGENTA))
            .unwrap();
        let object = summary(session, 0);
        assert!(!object.cropped);
        assert_bounds(object.bounds, [50.0, 75.0, 100.0, 125.0]);
        assert_eq!(copies_of_original(session), 0);
        assert_rect(session.image_crop(id).unwrap().rect, [0.0, 0.0, 1.0, 1.0]);
        for picture in [live(session), reopened(lib, session)] {
            assert_eq!(picture.pixel(75, 100), MAGENTA_SEEN);
            assert_eq!(picture.pixel(125, 100), [255, 255, 255, 255]);
        }
        session.undo().unwrap();
        session.undo().unwrap();
        assert!(!summary(session, 0).cropped);
        assert_eq!(copies_of_original(session), 1);
    });
}

#[test]
fn transparency_blend_and_other_clips_stay_on_the_new_picture() {
    let gs = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.5 /BM /Multiply >> >>";
    let content = "0.5 0.5 0.5 rg 0 0 200 200 re f q /G0 gs 100 50 m 128 50 150 72 150 100 c \
                   150 128 128 150 100 150 c 72 150 50 128 50 100 c 50 72 72 50 100 50 c W n \
                   q 100 0 0 100 50 50 cm /Im0 Do Q Q 0 0 1 rg 90 40 20 30 re f";
    let bytes = pdf("", gs, &[quadrants()], &[content]);
    with_session(bytes, |lib, session| {
        let original = live(session);
        let id = summary(session, 1).id;
        session
            .replace_image(id, png(100, 100, |_, _| MAGENTA))
            .unwrap();
        for picture in [live(session), reopened(lib, session)] {
            // 灰底上按正片叠底画一半不透明的洋红：R、B 不变暗，G 变成一半
            let [b, g, r, _] = picture.pixel(100, 100);
            assert!(
                r.abs_diff(128) <= 3 && b.abs_diff(128) <= 3 && g.abs_diff(64) <= 3,
                "{:?}",
                [r, g, b]
            );
            // 圆以外还是底色，盖在上面的蓝条照旧
            assert_eq!(picture.pixel(55, 55), original.pixel(55, 55));
            assert_eq!(picture.pixel(100, 155), original.pixel(100, 155));
        }
        assert_eq!(copies_of_original(session), 0, "换下来的原图不在文件里");
        // 圆形剪切还在：不能裁剪
        assert!(matches!(
            session.crop_image(id, Some([0.0, 0.0, 0.5, 0.5])),
            Err(EditError::Argument(_))
        ));
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
        assert_eq!(copies_of_original(session), 1);
    });
}

#[test]
fn a_placed_seal_keeps_its_opacity_and_kind() {
    with_session(simple(), |lib, session| {
        let (id, _) = session
            .place_image(
                0,
                ImageKind::Seal,
                png(40, 40, |_, _| [220, 0, 0, 255]),
                (10.0, 10.0),
            )
            .unwrap();
        session.set_image_opacity(&[id], 0.5).unwrap();
        let before = summary(session, 1);
        session
            .replace_image(id, png(40, 40, |_, _| [0, 0, 220, 255]))
            .unwrap();
        let after = summary(session, 1);
        let info = after.image.clone().unwrap();
        assert_eq!((info.kind, info.opacity), (ImageKind::Seal, Some(0.5)));
        assert_eq!(info.name, "换上的.png");
        assert_bounds(after.bounds, {
            let b = before.bounds.unwrap();
            [b.left, b.bottom, b.right, b.top]
        });
        let [b, g, r, _] = reopened(lib, session).pixel(20, 20);
        assert!(
            b > 200 && r.abs_diff(128) <= 3 && g.abs_diff(128) <= 3,
            "{:?}",
            [r, g, b]
        );
        // 重开之后还是半透明、正片叠底的印章
        let saved = session.save_full().unwrap();
        let doc = Document::load_shared(lib, saved.bytes, None).unwrap();
        let page = doc.page(0).unwrap();
        assert!(page.object(1).unwrap().has_transparency());
        session.undo().unwrap();
        session.redo().unwrap();
    });
}

/// 图放在内容层里（`/OC /oc1 BDC`，按页面资源名字引用图层）。
fn layered(content: &str, resources_extra: &str) -> Vec<u8> {
    let resources =
        format!("/XObject << /Im0 4 0 R >> /Properties << /oc1 5 0 R >> {resources_extra}");
    let layer = b"<< /Type /OCG /Name (stamps) >>".to_vec();
    let mut bytes = pdf("", &resources, &[quadrants(), layer], &[content]);
    let catalog = b"<< /Type /Catalog /Pages 2 0 R >>";
    let with_layers =
        b"<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R] /D << >> >> >>";
    let at = bytes
        .windows(catalog.len())
        .position(|w| w == catalog)
        .unwrap();
    // 目录对象变长了，交叉引用表的偏移就不准了；PDFium 会重建
    bytes.splice(at..at + catalog.len(), with_layers.iter().copied());
    bytes
}

fn layer_of(lib: &Library, session: &Session<'_>, z: usize) -> Option<String> {
    let saved = session.save_full().unwrap();
    let doc = Document::load_shared(lib, saved.bytes, None).unwrap();
    let page = doc.page(0).unwrap();
    page.object(z).unwrap().mark_string("OC", "Name")
}

#[test]
fn the_layer_of_a_cropped_or_replaced_image_is_kept() {
    let content = "/OC /oc1 BDC q 100 0 0 100 50 50 cm /Im0 Do Q EMC";
    let translucent = "/OC /oc1 BDC q /G0 gs 100 0 0 100 50 50 cm /Im0 Do Q EMC";
    for (bytes, replace) in [
        (layered(content, ""), false),
        (
            layered(translucent, "/ExtGState << /G0 << /ca 0.5 >> >>"),
            true,
        ),
        (layered(content, ""), true),
    ] {
        with_session(bytes, |lib, session| {
            assert_eq!(layer_of(lib, session, 0).as_deref(), Some("stamps"));
            let id = summary(session, 0).id;
            if replace {
                session.replace_image(id, wide(MAGENTA)).unwrap();
            } else {
                session.crop_image(id, Some([0.0, 0.0, 0.5, 0.5])).unwrap();
            }
            assert_eq!(layer_of(lib, session, 0).as_deref(), Some("stamps"));
        });
    }
}

/// 文件里有几个页面对象：借来改对象的临时页、草稿页不许留在存出的文件里。
fn page_objects(bytes: std::sync::Arc<Vec<u8>>) -> usize {
    let pdf = PdfDocument::load_shared(bytes).unwrap();
    (1..=pdf.max_object_number())
        .filter_map(|number| pdf.object(number))
        .filter(|object| {
            object
                .as_dict()
                .and_then(|dict| dict.get(b"Type"))
                .and_then(PdfObject::as_name)
                == Some(b"Page")
        })
        .count()
}

#[test]
fn no_temporary_page_is_left_in_the_file() {
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /a0 << /ca 0.5 >> >>";
    let content = "q /a0 gs 100 0 0 100 50 50 cm /Im0 Do Q";
    for bytes in [simple(), pdf("", resources, &[quadrants()], &[content])] {
        with_session(bytes, |_, session| {
            let id = summary(session, 0).id;
            session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
            session.replace_image(id, wide(MAGENTA)).unwrap();
            assert_eq!(session.page_count(), 1);
            assert_eq!(page_objects(session.save_full().unwrap().bytes), 1);
            let incremental = session.save_incremental().unwrap();
            assert_eq!(page_objects(incremental.bytes), 1);
        });
    }
}

#[test]
fn an_image_with_a_direct_graphics_state_goes_through_a_copy() {
    // cairo 那样直接写在页面资源里的图形状态字典
    let resources = "/XObject << /Im0 4 0 R >> \
                     /ExtGState << /a0 << /CA 1 /ca 1 >> /a1 << /ca 0.5 >> >>";
    let content = "q /a1 gs 100 0 0 100 50 50 cm /Im0 Do Q q /a0 gs 1 0 0 rg 0 0 20 20 re f Q";
    let bytes = pdf("", resources, &[quadrants()], &[content]);
    with_session(bytes, |lib, session| {
        let original = live(session);
        let id = summary(session, 0).id;
        let area = [50, 50, 150, 150];
        let left = [50, 50, 100, 150];
        session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
        assert_cut(&original, &live(session), area, left);
        assert_cut(&original, &reopened(lib, session), area, left);
        assert_eq!(copies_of_original(session), 1);
        session.undo().unwrap();
        session.redo().unwrap();
        // 删掉再撤销：图形状态字典从资源里摘掉又放回去
        session.delete(&[id]).unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        session.replace_image(id, wide(MAGENTA)).unwrap();
        assert_eq!(copies_of_original(session), 0);
        session.delete(&[id]).unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        session.delete(&[id]).unwrap();
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
    });
}

/// 4×4 的内联图像，颜色空间按页面资源名字写。
fn inline_image() -> String {
    let pixels: Vec<u8> = (0..16u8)
        .flat_map(|i| [i * 16, 255 - i * 16, 100])
        .collect();
    format!(
        "BI /W 4 /H 4 /CS /CS0 /BPC 8 /F /AHx ID {}> EI",
        hex(&pixels)
    )
}

#[test]
fn inline_images_are_cropped_and_replaced_unless_they_need_a_copy() {
    let resources = "/ColorSpace << /CS0 [/CalRGB << /WhitePoint [0.95 1 1.089] >>] >> \
                     /ExtGState << /G0 << /ca 0.5 >> >>";
    for gs in ["", "/G0 gs "] {
        let content = format!(
            "q {gs}100 0 0 100 50 50 cm {} Q 0 0 1 rg 0 0 40 40 re f",
            inline_image()
        );
        with_session(pdf("", resources, &[], &[&content]), |lib, session| {
            let original = live(session);
            let id = summary(session, 0).id;
            session.crop_image(id, Some([0.0, 0.0, 1.0, 0.5])).unwrap();
            let (area, top) = ([50, 50, 150, 150], [50, 50, 150, 100]);
            assert_cut(&original, &live(session), area, top);
            assert_cut(&original, &reopened(lib, session), area, top);
            session.crop_image(id, None).unwrap();
            assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
            let replaced = session.replace_image(id, png(10, 10, |_, _| MAGENTA));
            if gs.is_empty() {
                replaced.unwrap();
                for picture in [live(session), reopened(lib, session)] {
                    assert_eq!(picture.pixel(100, 100), MAGENTA_SEEN);
                }
                session.undo().unwrap();
                assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
            } else {
                // 半透明的内联图像换像素要先复制一份，复制出来还是内联的
                let error = replaced.unwrap_err();
                assert!(
                    matches!(&error, EditError::Argument(m) if m == "替换后外观会变，不能替换这张图"),
                    "{error}"
                );
                assert_cut(&original, &live(session), [0; 4], [0; 4]);
            }
        });
    }
}

#[test]
fn a_rectangle_clip_from_other_software_is_a_crop() {
    // 别的软件把图和一条线放在同一个剪切里
    let content = "q 70 60 50 70 re W n q 100 0 0 100 50 50 cm /Im0 Do Q 4 w 60 65 m 200 65 l S Q";
    with_session(
        pdf("", XOBJECT, &[quadrants()], &[content]),
        |lib, session| {
            const WHITE: [u8; 4] = [255, 255, 255, 255];
            let original = live(session);
            let object = summary(session, 0);
            assert!(object.cropped);
            assert_bounds(object.bounds, [70.0, 60.0, 120.0, 130.0]);
            assert_rect(
                session.image_crop(object.id).unwrap().rect,
                [0.2, 0.2, 0.7, 0.9],
            );
            session
                .crop_image(object.id, Some([0.0, 0.0, 1.0, 0.5]))
                .unwrap();
            for picture in [live(session), reopened(lib, session)] {
                // 图露出上半；线照旧剪在原来的框里
                assert_ne!(picture.pixel(60, 60), WHITE);
                assert_eq!(picture.pixel(100, 120), WHITE);
                assert_eq!(picture.pixel(100, 135), original.pixel(100, 135));
                assert_eq!(picture.pixel(130, 135), WHITE);
            }
            session.crop_image(object.id, None).unwrap();
            for picture in [live(session), reopened(lib, session)] {
                // 整张图露出来了，线还是只在剪切里
                assert_ne!(picture.pixel(60, 60), WHITE);
                assert_ne!(picture.pixel(140, 140), WHITE);
                assert_eq!(picture.pixel(100, 135), original.pixel(100, 135));
                assert_eq!(picture.pixel(160, 135), WHITE);
            }
            assert!(!summary(session, 0).cropped);
        },
    );
}

/// 一张图（`dict` 是图像字典里的条目，`data` 是像素）放成 100 pt 见方，打开后读它的预览图。
fn preview_of(dict: &str, data: &[u8], before: &str) -> ImageCropView {
    let content = format!("{before} {PLACED}");
    let bytes = pdf("", XOBJECT, &[image(dict, data)], &[&content]);
    let mut found = None;
    with_session(bytes, |_, session| {
        let id = summary(session, 0).id;
        found = Some(session.image_crop(id).unwrap());
    });
    found.unwrap()
}

/// 预览图上 `(x, y)`（按 0–1 给）的像素，BGRA。
fn at(view: &ImageCropView, x: f32, y: f32) -> [u8; 4] {
    let bitmap = &view.bitmap;
    bitmap.pixel(
        (x * bitmap.width() as f32) as u32,
        (y * bitmap.height() as f32) as u32,
    )
}

#[test]
fn previews_of_masks_and_other_color_spaces_are_right() {
    // 左半画、右半不画的单色蒙版，用填充色画
    let stencil = preview_of(
        "/Width 2 /Height 1 /ImageMask true /BitsPerComponent 1",
        &[0b0100_0000],
        "0 1 0 rg",
    );
    assert_eq!(at(&stencil, 0.25, 0.5), [0, 255, 0, 255]);
    assert_eq!(at(&stencil, 0.75, 0.5)[3], 0);

    let cmyk = preview_of(
        "/Width 1 /Height 1 /ColorSpace /DeviceCMYK /BitsPerComponent 8",
        &[255, 0, 0, 0],
        "",
    );
    let [b, g, r, a] = at(&cmyk, 0.5, 0.5);
    assert!(a == 255 && r < 80 && g > 120 && b > 180, "{:?}", [r, g, b]);

    let indexed = preview_of(
        "/Width 2 /Height 1 /ColorSpace [/Indexed /DeviceRGB 1 <FF0000 0000FF>] \
         /BitsPerComponent 8",
        &[0, 1],
        "",
    );
    assert_eq!(at(&indexed, 0.25, 0.5), [0, 0, 255, 255]);
    assert_eq!(at(&indexed, 0.75, 0.5), [255, 0, 0, 255]);

    // 颜色键遮罩：红的地方看不见
    let keyed = preview_of(
        "/Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 \
         /Mask [250 255 0 5 0 5]",
        &[255, 0, 0, 0, 0, 255],
        "",
    );
    assert_eq!(at(&keyed, 0.25, 0.5)[3], 0);
    assert_eq!(at(&keyed, 0.75, 0.5), [255, 0, 0, 255]);
}

/// 图的颜色空间按名字写在页面资源里：预览照页面上的颜色画，不带裁剪和不透明度。（`GetRenderedBitmap` 不带页面资源，
/// 画出来全透明。）
#[test]
fn previews_of_named_color_spaces_show_the_picture() {
    // 两个像素：红、蓝
    for (space, data) in [
        ("/DeviceRGB", &[255, 0, 0, 0, 0, 255][..]),
        ("[/Indexed /DeviceRGB 1 <FF0000 0000FF>]", &[0, 1][..]),
    ] {
        let dict = "/Width 2 /Height 1 /ColorSpace /CS0 /BitsPerComponent 8";
        let resources = format!(
            "/XObject << /Im0 4 0 R >> /ColorSpace << /CS0 {space} >> \
             /ExtGState << /G0 << /ca 0.5 >> >>"
        );
        let content = "q 60 60 30 30 re W n /G0 gs 100 0 0 100 50 50 cm /Im0 Do Q";
        with_session(
            pdf("", &resources, &[image(dict, data)], &[content]),
            |_, session| {
                let id = summary(session, 0).id;
                let view = session.image_crop(id).unwrap();
                assert_eq!(at(&view, 0.25, 0.5), [0, 0, 255, 255], "{space}");
                assert_eq!(at(&view, 0.75, 0.5), [255, 0, 0, 255], "{space}");
            },
        );
    }
}

#[test]
fn the_preview_keeps_transparency_and_ignores_the_opacity() {
    let mask = stream(
        "/Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray \
         /BitsPerComponent 8 /Filter /ASCIIHexDecode",
        b"00FF>",
    );
    let soft = image(
        "/Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 5 0 R",
        &[0, 200, 0, 0, 200, 0],
    );
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.25 >> >>";
    let content = "q /G0 gs 100 0 0 100 50 50 cm /Im0 Do Q";
    with_session(
        pdf("", resources, &[soft, mask], &[content]),
        |_, session| {
            let id = summary(session, 0).id;
            let view = session.image_crop(id).unwrap();
            assert_eq!(at(&view, 0.25, 0.5)[3], 0);
            let [_, g, _, a] = at(&view, 0.75, 0.5);
            assert!(g == 200 && a == 255, "{g} {a}");
        },
    );
}

#[test]
fn reading_the_preview_changes_nothing() {
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.5 >> >>";
    let content = "q 60 60 50 50 re W n q /G0 gs 100 0 0 100 50 50 cm /Im0 Do Q Q";
    let bytes = pdf("", resources, &[quadrants()], &[content]);
    with_session(bytes, |_, session| {
        let id = summary(session, 0).id;
        let before = session.save_full().unwrap().bytes;
        let picture = live(session);
        let summaries = session.objects(0).unwrap();
        let view = session.image_crop(id).unwrap();
        // 整张图，不带裁剪和不透明度
        assert_eq!(at(&view, 0.05, 0.05)[3], 255);
        assert_eq!(session.version(), 0);
        assert!(!session.can_undo());
        assert_eq!(session.objects(0).unwrap(), summaries);
        assert_eq!(live(session).bgra(), picture.bgra());
        let after = session.save_full().unwrap().bytes;
        assert!(
            without_id(&after) == without_id(&before),
            "存出来的文件变了"
        );
    });
}

/// 去掉文件尾里每次存盘随机生成的 `/ID`。
pub(super) fn without_id(bytes: &[u8]) -> Vec<u8> {
    let start = bytes
        .windows(3)
        .position(|window| window == b"/ID")
        .unwrap_or(bytes.len());
    let end = bytes[start..]
        .iter()
        .position(|&byte| byte == b']')
        .map_or(start, |at| start + at + 1);
    [&bytes[..start], &bytes[end..]].concat()
}

#[test]
fn only_the_area_that_should_change_may_change() {
    let matrix = Matrix {
        a: 100.0,
        b: 0.0,
        c: 0.0,
        d: 100.0,
        e: 50.0,
        f: 150.0,
    };
    // 页面 200×300，图在页面上是 x 50–150、y 150–250，画面上是 x 50–150、y 50–150
    let allowed = |after| Allowed {
        matrix,
        display: display(0),
        page: (200.0, 300.0),
        pixels: (100, 100),
        before: UnitRect::FULL,
        after,
    };
    let left = UnitRect {
        u1: 0.5,
        ..UnitRect::FULL
    };
    let white = Bitmap::filled(200, 300, [255, 255, 255, 255]);
    let changed = |x: u32, y: u32| {
        let mut bitmap = white.clone();
        for dy in 0..6 {
            for dx in 0..6 {
                bitmap.put_pixel(x + dx, y + dy, [0, 0, 0, 255]);
            }
        }
        bitmap
    };
    // 裁成左半：只有右半（和边上的一像素）可以变
    let crop = allowed(Some(left));
    assert!(crop.matches(&white, &white));
    assert!(crop.matches(&white, &changed(120, 100)));
    assert!(!crop.matches(&white, &changed(70, 100)));
    assert!(!crop.matches(&white, &changed(10, 10)));
    // 替换：原来露出的部分里怎么变都行，外面不行
    let replace = allowed(None);
    assert!(replace.matches(&white, &changed(70, 100)));
    assert!(replace.matches(&white, &changed(120, 100)));
    assert!(!replace.matches(&white, &changed(155, 100)));
    assert!(!replace.matches(&white, &changed(70, 200)));

    // 斜着画的图：图里面按块比平均色——整片变了色还是查得出来，零星几个像素不一样不算；图外面照旧逐个比
    let turned = Allowed {
        matrix: Matrix {
            a: 98.48,
            b: 17.36,
            c: -17.36,
            d: 98.48,
            e: 50.0,
            f: 120.0,
        },
        ..allowed(Some(left))
    };
    let painted = |x: u32, y: u32, side: u32, gray: u8| {
        let mut bitmap = white.clone();
        for dy in 0..side {
            for dx in 0..side {
                bitmap.put_pixel(x + dx, y + dy, [gray, gray, gray, 255]);
            }
        }
        bitmap
    };
    assert!(turned.matches(&white, &white));
    assert!(!turned.matches(&white, &painted(50, 110, 32, 200)));
    assert!(turned.matches(&white, &painted(64, 122, 4, 0)));
    assert!(!turned.matches(&white, &painted(10, 10, 6, 0)));
}

#[test]
fn a_change_that_fails_the_check_is_taken_back() {
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /a0 << /ca 0.5 >> >>";
    let content = "q /a0 gs 100 0 0 100 50 50 cm /Im0 Do Q";
    for bytes in [simple(), pdf("", resources, &[quadrants()], &[content])] {
        with_session(bytes, |lib, session| {
            let original = live(session);
            let summaries = session.objects(0).unwrap();
            let id = summaries[0].id;
            FAIL_CHECK.set(true);
            let cropped = session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0]));
            let replaced = session.replace_image(id, wide(MAGENTA));
            FAIL_CHECK.set(false);
            for (result, message) in [
                (cropped, "裁剪后外观会变，不能裁剪这张图"),
                (replaced, "替换后外观会变，不能替换这张图"),
            ] {
                let error = result.map(|change| change.version).unwrap_err();
                assert!(
                    matches!(&error, EditError::Argument(m) if m == message),
                    "{error}"
                );
            }
            assert_eq!(session.version(), 0);
            assert!(!session.can_undo() && !session.can_redo());
            assert_eq!(session.objects(0).unwrap(), summaries);
            assert_cut(&original, &live(session), [0; 4], [0; 4]);
            assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
            assert_eq!(copies_of_original(session), 1);
            // 撤回之后照常能做
            session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
            assert_cut(
                &original,
                &reopened(lib, session),
                [50, 50, 150, 150],
                [50, 50, 100, 150],
            );
        });
    }
}

#[test]
fn one_of_two_placements_of_an_image_changes_alone() {
    let content = "q 60 0 0 60 10 10 cm /Im0 Do Q q /G0 gs 60 0 0 60 120 120 cm /Im0 Do Q";
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.5 >> >>";
    let bytes = pdf("", resources, &[quadrants()], &[content]);
    with_session(bytes, |lib, session| {
        let original = live(session);
        for z in [0, 1] {
            let id = summary(session, z).id;
            // 位图上两张图的位置：左下 (10..70, 130..190)，右上 (120..180, 20..80)
            let area = if z == 0 {
                [10, 130, 70, 190]
            } else {
                [120, 20, 180, 80]
            };
            session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
            let keep = [area[0], area[1], area[0] + 30, area[3]];
            assert_cut(&original, &reopened(lib, session), area, keep);
            session
                .replace_image(id, png(10, 10, |_, _| MAGENTA))
                .unwrap();
            for picture in [live(session), reopened(lib, session)] {
                for y in 0..200 {
                    for x in 0..200 {
                        if !(area[0]..area[2]).contains(&x) || !(area[1]..area[3]).contains(&y) {
                            assert_eq!(picture.pixel(x, y), original.pixel(x, y), "({x}, {y})");
                        }
                    }
                }
            }
            session.undo().unwrap();
            session.undo().unwrap();
            assert_cut(&original, &live(session), [0; 4], [0; 4]);
        }
    });
}

#[test]
fn a_moved_and_scaled_crop_stays_a_crop() {
    with_session(simple(), |lib, session| {
        let id = summary(session, 0).id;
        session.crop_image(id, Some([0.0, 0.0, 0.5, 0.5])).unwrap();
        // 缩到一半再挪：剪切跟着走
        let matrix = Matrix {
            a: 0.5,
            b: 0.0,
            c: 0.0,
            d: 0.5,
            e: 40.0,
            f: 30.0,
        };
        session.transform(&[id], matrix).unwrap();
        let object = summary(session, 0);
        assert!(object.cropped);
        assert_bounds(object.bounds, [65.0, 80.0, 90.0, 105.0]);
        assert_rect(session.image_crop(id).unwrap().rect, [0.0, 0.0, 0.5, 0.5]);
        session.crop_image(id, Some([0.5, 0.0, 1.0, 1.0])).unwrap();
        assert_bounds(summary(session, 0).bounds, [90.0, 55.0, 115.0, 105.0]);
        let picture = reopened(lib, session);
        assert_ne!(picture.pixel(100, 120), [255, 255, 255, 255]);
        assert_eq!(picture.pixel(80, 120), [255, 255, 255, 255]);
        session.crop_image(id, None).unwrap();
        assert_bounds(summary(session, 0).bounds, [65.0, 55.0, 115.0, 105.0]);
    });
}

#[test]
fn an_image_placed_on_an_overlay_only_page_can_be_cropped_and_replaced() {
    let page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>".to_vec();
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page.clone(),
        page,
        stream("", b"0 0 1 rg 10 10 50 50 re f"),
    ];
    with_session(build_pdf(&objects), |lib, session| {
        let (id, _) = session
            .place_image(0, ImageKind::Image, wide([0, 128, 0, 255]), (60.0, 150.0))
            .unwrap();
        let original = live(session);
        session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
        session.replace_image(id, wide(MAGENTA)).unwrap();
        assert_eq!(summary(session, 1).image.unwrap().name, "换上的.png");
        session.undo().unwrap();
        session.undo().unwrap();
        assert_cut(&original, &live(session), [0; 4], [0; 4]);
        assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
    });
}

/// 图像字典里的颜色空间是个名字、定义在页面资源里：复制、放回原页时不能丢。
#[test]
fn an_image_whose_color_space_is_named_by_the_page_is_cropped_and_replaced() {
    let resources = "/XObject << /Im0 4 0 R >> /ExtGState << /G0 << /ca 0.5 >> >> \
                     /ColorSpace << /CS0 [/CalRGB << /WhitePoint [0.95 1 1.089] >>] >>";
    let named = image(
        "/Width 100 /Height 100 /ColorSpace /CS0 /BitsPerComponent 8",
        &quadrant_pixels(),
    );
    for gs in ["", "/G0 gs "] {
        let content = format!("q {gs}100 0 0 100 50 50 cm /Im0 Do Q");
        let bytes = pdf("", resources, std::slice::from_ref(&named), &[&content]);
        with_session(bytes, |lib, session| {
            let original = live(session);
            let id = summary(session, 0).id;
            session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
            for picture in [live(session), reopened(lib, session)] {
                assert_cut(&original, &picture, [50, 50, 150, 150], [50, 50, 100, 150]);
            }
            session.replace_image(id, wide(MAGENTA)).unwrap();
            // 换上的图放在左半的框里；半透明的叠在白纸上淡一半
            let expected = if gs.is_empty() {
                MAGENTA_SEEN
            } else {
                [255, 128, 255, 255]
            };
            for picture in [live(session), reopened(lib, session)] {
                let got = picture.pixel(75, 100);
                assert!((0..3).all(|i| got[i].abs_diff(expected[i]) <= 2), "{got:?}");
                assert_eq!(picture.pixel(125, 100), [255, 255, 255, 255]);
            }
            session.undo().unwrap();
            session.undo().unwrap();
            assert_cut(&original, &live(session), [0; 4], [0; 4]);
            assert_cut(&original, &reopened(lib, session), [0; 4], [0; 4]);
        });
    }
}

#[test]
fn a_turned_or_sheared_image_is_cropped_along_its_own_edges() {
    for [a, b, c, d, e, f] in [
        [98.48, 17.36, -17.36, 98.48, 60.0, 40.0],
        [100.0, 0.0, 30.0, 80.0, 30.0, 60.0],
    ] {
        let content = format!("q {a} {b} {c} {d} {e} {f} cm /Im0 Do Q");
        let resources = "/XObject << /Im0 4 0 R >>";
        with_session(
            pdf("", resources, &[quadrants()], &[&content]),
            |lib, session| {
                let id = summary(session, 0).id;
                session.crop_image(id, Some([0.0, 0.0, 0.5, 1.0])).unwrap();
                let matrix = Matrix { a, b, c, d, e, f };
                let expected = transform_rect(
                    matrix,
                    Rect {
                        left: 0.0,
                        bottom: 0.0,
                        right: 0.5,
                        top: 1.0,
                    },
                );
                let bounds = summary(session, 0).bounds.unwrap();
                assert_bounds(
                    Some(bounds),
                    [expected.left, expected.bottom, expected.right, expected.top],
                );
                assert_rect(session.image_crop(id).unwrap().rect, [0.0, 0.0, 0.5, 1.0]);
                // 页面上：左半里一点还在，右半里一点没了
                let at = |u: f32, v: f32| {
                    let (x, y) = matrix.apply(u, v);
                    (x.round() as u32, (200.0 - y).round() as u32)
                };
                let picture = reopened(lib, session);
                let (x, y) = at(0.25, 0.75);
                assert_ne!(picture.pixel(x, y), [255, 255, 255, 255]);
                let (x, y) = at(0.75, 0.75);
                assert_eq!(picture.pixel(x, y), [255, 255, 255, 255]);
                session.crop_image(id, None).unwrap();
                assert!(!summary(session, 0).cropped);
                let (x, y) = at(0.75, 0.75);
                assert_ne!(reopened(lib, session).pixel(x, y), [255, 255, 255, 255]);
            },
        );
    }
}
