//! 剪切路径编辑（`edit.setClip`）：各种对象套上形状、去掉剪切，画面、摘要、撤销、存盘，和拒绝的情况。
//!
//! 画面和手写好剪切的同一页比：两边都是 PDFium 画的，只许剪切边上差几个像素。

use std::sync::Arc;

use magpdf_content::PdfDocument;
use magpdf_content::map::map_page;
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_content::rewrite::reachable_objects;
use magpdf_ipc::messages::{Color, ColorSpace, LineDash, ShapeKind};
use pdfium_sys::{Bitmap, Document, Library, Matrix, ObjectKind, Rect, RenderOptions};

use crate::compare::{Thresholds, compare};
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{
    Change, EditError, HitMode, ObjectId, ObjectSummary, Paint, Session, ShapeSpec, ZOrder,
};

thread_local! {
    /// 让改完的核对说“不一样”：正常不会不过，要靠它测没过的时候有没有换回去。每个测试一个线程，互不影响。
    pub(super) static FAIL_CHECK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 测试文件的资源里都有的：字体 `/F1`、图像 `/Im1`、表单 `/Fm0`、里面画着渐变的表单 `/FmS`、渐变 `/Sh1`。
fn file(page: &str, resources: &str, pages: &[&[&str]]) -> Vec<u8> {
    file_with(page, resources, &[], pages)
}

/// 同 [`file`]，另加对象 `extra`（编号从 8 起，第一个在资源里叫 `/X8`）。
fn file_with(page: &str, resources: &str, extra: &[String], pages: &[&[&str]]) -> Vec<u8> {
    // 4×4 的图：四个 2×2 的色块
    let mut pixels = String::new();
    for row in 0..4 {
        for col in 0..4 {
            pixels.push_str(["ff0000", "00ff00", "0000ff", "ffff00"][(row / 2) * 2 + col / 2]);
        }
    }
    pixels.push('>');
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        String::new(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>".to_owned(),
        stream(
            "/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            &pixels,
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 60 60]",
            "0 0.6 0 rg 0 0 60 60 re f 0 0 1 rg 15 15 30 30 re f",
        ),
        "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 200 200] /Function << /FunctionType 2 \
         /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 60 60] /Resources << /Shading << /Sh1 6 0 R \
             >> >>",
            "/Sh1 sh",
        ),
    ];
    objects.extend_from_slice(extra);
    let x8 = if extra.is_empty() { "" } else { "/X8 8 0 R" };
    let resources = format!(
        "<< /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R /Fm0 5 0 R /FmS 7 0 R {x8} >> /Shading \
         << /Sh1 6 0 R >> {resources} >>"
    );
    let mut kids = Vec::new();
    for streams in pages {
        let number = objects.len() + 1;
        kids.push(format!("{number} 0 R"));
        let contents: Vec<String> = (0..streams.len())
            .map(|i| format!("{} 0 R", number + 1 + i))
            .collect();
        let contents = match contents.as_slice() {
            [one] => one.clone(),
            many => format!("[{}]", many.join(" ")),
        };
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] {page} /Resources {resources} \
             /Contents {contents} >>"
        ));
        objects.extend(streams.iter().map(|data| stream("", data)));
    }
    objects[1] = format!(
        "<< /Type /Pages /Kids [{}] /Count {} >>",
        kids.join(" "),
        kids.len()
    );
    assemble(&objects)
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

/// 一页、一条内容流。
fn sheet(content: &str) -> Vec<u8> {
    file("", "", &[&[content]])
}

/// 圆心 `(cx, cy)`、半轴 `rx`、`ry` 的椭圆的路径构造操作符。
fn ellipse(cx: f32, cy: f32, rx: f32, ry: f32) -> String {
    const K: f32 = 0.552_284_8;
    let (kx, ky) = (rx * K, ry * K);
    let (x0, x1, y0, y1) = (cx - rx, cx + rx, cy - ry, cy + ry);
    let (a, b, c, d) = (cy + ky, cx + kx, cx - kx, cy - ky);
    format!(
        "{x1} {cy} m {x1} {a} {b} {y1} {cx} {y1} c {c} {y1} {x0} {a} {x0} {cy} c \
         {x0} {d} {c} {y0} {cx} {y0} c {b} {y0} {x1} {d} {x1} {cy} c h"
    )
}

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

fn open<'lib>(lib: &'lib Library, bytes: Vec<u8>) -> Session<'lib> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn picture(doc: &Document<'_>) -> Bitmap {
    let page = doc.load_page(0).unwrap();
    page.render(RenderOptions::dpi(72.0)).unwrap()
}

fn rendered(lib: &Library, bytes: Vec<u8>) -> Bitmap {
    picture(&Document::load_bytes(lib, bytes, None).unwrap())
}

fn live(session: &Session<'_>) -> Bitmap {
    picture(session.document())
}

/// 页面坐标 `(x, y)` 处的颜色（RGB），页面 200×200、不旋转。
fn at(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = bitmap.pixel(x, bitmap.height() - 1 - y);
    [r, g, b]
}

const WHITE: [u8; 3] = [255, 255, 255];
const RED: [u8; 3] = [255, 0, 0];
const BLUE: [u8; 3] = [0, 0, 255];

#[track_caller]
fn assert_same(got: &Bitmap, want: &Bitmap, what: &str) {
    let thresholds = Thresholds::default();
    let result = compare(got, want, &thresholds);
    assert!(result.passes(&thresholds), "{what}：{result:?}");
}

#[track_caller]
fn assert_rect(got: Option<Rect>, want: [f32; 4]) {
    let got = got.expect("有包围盒");
    let got = [got.left, got.bottom, got.right, got.top];
    assert!(
        got.iter().zip(want).all(|(a, b)| (a - b).abs() < 0.5),
        "{got:?} 应是 {want:?}"
    );
}

fn objects(session: &mut Session<'_>) -> Vec<ObjectSummary> {
    session.objects(0).unwrap()
}

fn ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    objects(session).iter().map(|o| o.id).collect()
}

/// 页面上最上面的是形状，下面的全剪到它里面。
fn clip_by_top(session: &mut Session<'_>) -> (Vec<ObjectId>, ObjectId, Change) {
    let mut targets = ids(session);
    let shape = targets.pop().unwrap();
    let change = session.set_clip(&targets, Some(shape)).unwrap();
    (targets, shape, change)
}

/// 存出来的文件里字典的 `key` 是名字 `value` 的对象有几个。
fn count(bytes: &Arc<Vec<u8>>, key: &[u8], value: &[u8]) -> usize {
    let pdf = PdfDocument::load_shared(Arc::clone(bytes)).unwrap();
    reachable_objects(&pdf)
        .into_iter()
        .filter_map(|number| pdf.object(number))
        .filter(|object| {
            let dict = match object {
                PdfObject::Dict(dict) => dict,
                PdfObject::Stream(stream) => &stream.dict,
                _ => return false,
            };
            dict.get(key).and_then(PdfObject::as_name) == Some(value)
        })
        .count()
}

/// 完整保存、增量保存各存一份，重新打开的画面都要和 `want` 一样。
#[track_caller]
fn assert_saved(lib: &Library, session: &Session<'_>, want: &Bitmap) {
    let full = session.save_full().unwrap();
    assert_same(
        &picture(&Document::load_shared(lib, full.bytes, None).unwrap()),
        want,
        "完整保存",
    );
    let appended = session.save_incremental().unwrap();
    assert_same(
        &picture(&Document::load_shared(lib, appended.bytes, None).unwrap()),
        want,
        "增量保存",
    );
}

#[test]
fn every_kind_of_object_is_cut_to_the_shape_and_can_be_undone_and_saved() {
    with_lib(|lib| {
        let shapes = "q 1 0 0 rg 20 20 60 60 re f Q\n\
                      BT /F1 30 Tf 105 40 Td (ABC) Tj ET\n\
                      q 60 0 0 60 20 110 cm /Im1 Do Q\n\
                      q 1 0 0 1 110 85 cm /Fm0 Do Q\n\
                      q 100 150 80 40 re W n /Sh1 sh Q";
        let circle = ellipse(100.0, 100.0, 70.0, 70.0);
        let mut session = open(lib, sheet(&format!("{shapes}\nq 0.5 w 0 G {circle} S Q")));
        let before = live(&session);
        let original = ids(&mut session);
        let want = rendered(lib, sheet(&format!("q {circle} W n\n{shapes}\nQ")));

        let (targets, shape, change) = clip_by_top(&mut session);
        let changed = &change.pages[0];
        assert_eq!(changed.removed, [shape]);
        assert!(targets.iter().all(|id| changed.modified.contains(id)));
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "用形状剪切 5 个对象"
        );
        let after = live(&session);
        assert_same(&after, &want, "剪切后");
        assert_eq!(at(&after, 25, 25), WHITE, "红方块在圆外面的角没了");
        assert_eq!(at(&after, 70, 70), RED, "圆里面的照旧");

        let summaries = objects(&mut session);
        assert_eq!(summaries.iter().map(|o| o.id).collect::<Vec<_>>(), targets);
        assert!(summaries.iter().all(|o| o.clipped && o.pickable));
        assert_eq!(
            summaries.iter().map(|o| o.kind).collect::<Vec<_>>(),
            [
                ObjectKind::Path,
                ObjectKind::Text,
                ObjectKind::Image,
                ObjectKind::Form,
                ObjectKind::Shading
            ]
        );
        assert_rect(summaries[0].bounds, [30.0, 30.0, 80.0, 80.0]);
        assert_rect(summaries[2].bounds, [30.0, 110.0, 80.0, 170.0]);
        assert_rect(summaries[3].bounds, [110.0, 85.0, 170.0, 145.0]);
        assert_rect(summaries[4].bounds, [100.0, 150.0, 170.0, 170.0]);
        assert_saved(lib, &session, &want);
        let saved = session.save_full().unwrap();
        let mut again = open(lib, saved.bytes.as_ref().clone());
        assert!(objects(&mut again).iter().all(|o| o.clipped));

        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销");
        assert_eq!(ids(&mut session), original);
        let clipped: Vec<bool> = objects(&mut session).iter().map(|o| o.clipped).collect();
        assert_eq!(
            clipped,
            [false, false, false, false, true, false],
            "渐变原来就带着剪切"
        );
        session.redo().unwrap();
        assert_eq!(live(&session).bgra(), after.bgra(), "重做");
        assert_saved(lib, &session, &want);
    });
}

#[test]
fn a_shape_with_a_hole_and_a_matrix_follows_its_fill_rule() {
    with_lib(|lib| {
        let fill = "q 0 0 1 rg 10 10 180 180 re f Q";
        // 按页面坐标：方框 40..160，里面一个半径 30 的圆
        let outline = format!(
            "40 40 m 160 40 l 160 160 l 40 160 l h {}",
            ellipse(100.0, 100.0, 30.0, 30.0)
        );
        let drawn = format!(
            "q 2 0 0 2 0 0 cm 20 20 m 80 20 l 80 80 l 20 80 l h {}",
            ellipse(50.0, 50.0, 15.0, 15.0)
        );
        for (operator, rule, hole) in [("f*", "W*", WHITE), ("f", "W", BLUE)] {
            let mut session = open(lib, sheet(&format!("{fill}\n{drawn} {operator} Q")));
            clip_by_top(&mut session);
            let after = live(&session);
            let want = sheet(&format!("q {outline} {rule} n\n{fill}\nQ"));
            assert_same(&after, &rendered(lib, want), operator);
            assert_eq!(at(&after, 100, 100), hole, "{operator}");
            assert_eq!(at(&after, 50, 50), BLUE);
            assert_eq!(at(&after, 20, 20), WHITE);
            assert_rect(objects(&mut session)[0].bounds, [40.0, 40.0, 160.0, 160.0]);
            assert_saved(lib, &session, &after);
        }
    });
}

#[test]
fn shapes_clip_in_page_coordinates_on_rotated_and_cropped_pages() {
    with_lib(|lib| {
        let shapes = "q 1 0 0 rg 30 40 90 70 re f Q\n\
                      BT /F1 40 Tf 60 120 Td (PDF) Tj ET\n\
                      q 40 0 0 40 120 40 cm /Im1 Do Q";
        let shape = ellipse(100.0, 100.0, 60.0, 45.0);
        for page in [
            "/Rotate 90",
            "/Rotate 180 /CropBox [20 30 180 170]",
            "/Rotate 270",
        ] {
            let content = format!("{shapes}\nq 0 g {shape} f Q");
            let mut session = open(lib, file(page, "", &[&[&content]]));
            let before = live(&session);
            let (targets, ..) = clip_by_top(&mut session);
            let want = format!("q {shape} W n\n{shapes}\nQ");
            let want = rendered(lib, file(page, "", &[&[&want]]));
            assert_same(&live(&session), &want, page);
            assert_saved(lib, &session, &want);
            session.set_clip(&targets, None).unwrap();
            let whole = rendered(lib, file(page, "", &[&[shapes]]));
            assert_same(&live(&session), &whole, "去掉剪切");
            session.undo().unwrap();
            session.undo().unwrap();
            assert_eq!(live(&session).bgra(), before.bgra(), "撤销 {page}");
        }
    });
}

#[test]
fn a_page_with_direct_graphics_states_is_clipped_through_a_copy() {
    with_lib(|lib| {
        let resources = "/ExtGState << /D0 << /ca 0.5 >> >>";
        let shapes = "q /D0 gs 1 0 0 rg 20 20 100 100 re f Q\n\
                      BT /F1 30 Tf 40 130 Td (ABC) Tj ET\n\
                      q 60 0 0 60 100 20 cm /Im1 Do Q";
        let shape = ellipse(90.0, 90.0, 70.0, 70.0);
        let content = format!("{shapes}\nq 0 G {shape} S Q");
        let mut session = open(lib, file("", resources, &[&[&content]]));
        let before = live(&session);
        clip_by_top(&mut session);
        let want = format!("q {shape} W n\n{shapes}\nQ");
        let want = rendered(lib, file("", resources, &[&[&want]]));
        let after = live(&session);
        assert_same(&after, &want, "剪切后");
        assert_eq!(at(&after, 70, 70), at(&want, 70, 70));
        assert!(![RED, WHITE].contains(&at(&after, 70, 70)), "半透明照旧");
        assert_saved(lib, &session, &want);
        let saved = session.save_full().unwrap();
        assert_eq!(
            count(&saved.bytes, b"Subtype", b"Image"),
            1,
            "图像没有多出副本"
        );
        assert_eq!(count(&saved.bytes, b"Type", b"Font"), 1, "字体没有多出副本");
        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销");
    });
}

/// 文件里原有剪切的一页：两个方块共用一个椭圆剪切，文字、表单是矩形剪切，图是三角形剪切。
fn clipped_page(first: bool, rest: bool) -> Vec<u8> {
    let oval = ellipse(65.0, 65.0, 40.0, 30.0);
    let wrap = |clip: &str, content: &str, keep: bool| {
        if keep {
            format!("q {clip} W n {content} Q")
        } else {
            format!("q {content} Q")
        }
    };
    let content = [
        wrap(&oval, "1 0 0 rg 20 20 60 60 re f", first),
        wrap(&oval, "0 0 1 rg 50 50 60 60 re f", rest),
        wrap(
            "120 20 30 30 re",
            "BT /F1 30 Tf 100 30 Td (ABC) Tj ET",
            rest,
        ),
        wrap(
            "30 120 m 80 120 l 55 180 l h",
            "60 0 0 60 20 120 cm /Im1 Do",
            rest,
        ),
        wrap("120 120 30 30 re", "1 0 0 1 110 110 cm /Fm0 Do", rest),
    ]
    .join("\n");
    // 前两个方块在同一个剪切组里
    let content = if first && rest {
        content.replacen(&format!(" Q\nq {oval} W n"), "", 1)
    } else {
        content
    };
    sheet(&content)
}

#[test]
fn clips_already_in_the_file_can_be_removed_one_object_at_a_time() {
    with_lib(|lib| {
        let mut session = open(lib, clipped_page(true, true));
        let before = live(&session);
        let all = ids(&mut session);
        assert_eq!(all.len(), 5);
        assert!(objects(&mut session).iter().all(|o| o.clipped));

        session.set_clip(&all[..1], None).unwrap();
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "去掉 1 个对象的剪切"
        );
        let one = live(&session);
        assert_same(
            &one,
            &rendered(lib, clipped_page(false, true)),
            "只去掉第一个的",
        );
        let clipped: Vec<bool> = objects(&mut session).iter().map(|o| o.clipped).collect();
        assert_eq!(clipped, [false, true, true, true, true]);
        assert_rect(objects(&mut session)[0].bounds, [20.0, 20.0, 80.0, 80.0]);

        // 有一个本来就没有剪切，跳过它
        session.set_clip(&all, None).unwrap();
        assert_eq!(
            session.history().entries.last().unwrap().label,
            "去掉 4 个对象的剪切"
        );
        let want = rendered(lib, clipped_page(false, false));
        assert_same(&live(&session), &want, "全去掉");
        assert!(objects(&mut session).iter().all(|o| !o.clipped));
        assert_saved(lib, &session, &want);
        let saved = session.save_full().unwrap();
        assert_eq!(count(&saved.bytes, b"Subtype", b"Image"), 1);
        assert_eq!(count(&saved.bytes, b"Type", b"Font"), 1);

        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), one.bgra(), "撤销第二步");
        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销第一步");
        assert_eq!(ids(&mut session), all);
        assert_saved(lib, &session, &before);
    });
}

#[test]
fn removing_the_clip_of_a_shading_lets_it_paint_the_whole_page() {
    with_lib(|lib| {
        let square = "q 1 0 0 rg 10 10 30 30 re f Q";
        let content = format!("{square}\nq 50 50 m 150 50 l 100 150 l h W n /Sh1 sh Q");
        let mut session = open(lib, sheet(&content));
        let shading = ids(&mut session)[1];
        session.set_clip(&[shading], None).unwrap();
        let want = rendered(lib, sheet(&format!("{square}\n/Sh1 sh")));
        assert_same(&live(&session), &want, "渐变铺满整页");
        assert_saved(lib, &session, &want);
    });
}

#[test]
fn a_mesh_gradient_is_clipped_and_unclipped() {
    with_lib(|lib| {
        // 自由三角网格：三个顶点红、绿、蓝。网格的范围 (20, 20)–(180, 180) 比它自带的剪切小
        let mesh = stream(
            "/ShadingType 4 /ColorSpace /DeviceRGB /BitsPerCoordinate 8 /BitsPerComponent 8 \
             /BitsPerFlag 8 /Decode [0 200 0 200 0 1 0 1 0 1] /Filter /ASCIIHexDecode",
            "001A1AFF0000 00E51A00FF00 0080E50000FF>",
        );
        let page = |content: &str| {
            assemble(&[
                "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
                "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Shading \
                 << /Sh1 5 0 R >> >> /Contents 4 0 R >>"
                    .to_owned(),
                stream("", content),
                mesh.clone(),
            ])
        };
        let gradient = "q 10 10 180 180 re W n /Sh1 sh Q";
        let shape = ellipse(100.0, 100.0, 95.0, 66.0);
        let mut session = open(lib, page(&format!("{gradient}\nq 0 G {shape} S Q")));
        let before = live(&session);
        let (targets, _, _) = clip_by_top(&mut session);
        let want = rendered(lib, page(&format!("q {shape} W n\n{gradient}\nQ")));
        assert_same(&live(&session), &want, "剪切后");
        assert_saved(lib, &session, &want);
        session.set_clip(&targets, None).unwrap();
        let whole = rendered(lib, page("/Sh1 sh"));
        assert_same(&live(&session), &whole, "去掉剪切");
        assert_saved(lib, &session, &whole);
        session.undo().unwrap();
        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销");
        // 撤销换回来的渐变对象还能接着改
        session.set_clip(&targets, None).unwrap();
        let again = rendered(lib, page(&format!("/Sh1 sh\nq 0 G {shape} S Q")));
        assert_same(&live(&session), &again, "撤销后去掉剪切");
    });
}

#[test]
fn a_form_with_a_shading_inside_is_clipped_like_any_object() {
    with_lib(|lib| {
        let form = "q 1 0 0 1 40 40 cm /FmS Do Q";
        let shape = ellipse(70.0, 70.0, 40.0, 25.0);
        let mut session = open(lib, sheet(&format!("{form}\nq 0 G {shape} S Q")));
        clip_by_top(&mut session);
        let want = rendered(lib, sheet(&format!("q {shape} W n {form} Q")));
        assert_same(&live(&session), &want, "剪切后");
        assert_saved(lib, &session, &want);
    });
}

#[test]
fn objects_in_different_content_streams_stay_in_their_streams() {
    with_lib(|lib| {
        let first = "q 1 0 0 rg 20 20 80 80 re f Q";
        let second = "q 0 0 1 rg 80 80 100 100 re f Q";
        let shape = ellipse(100.0, 100.0, 60.0, 60.0);
        let third = format!("{second}\nq 0 G {shape} S Q");
        let mut session = open(lib, file("", "", &[&[first, &third]]));
        clip_by_top(&mut session);
        let want = rendered(lib, sheet(&format!("q {shape} W n {first} {second} Q")));
        assert_same(&live(&session), &want, "剪切后");
        let saved = session.save_full().unwrap();
        let pdf = PdfDocument::load_shared(Arc::clone(&saved.bytes)).unwrap();
        let info = walk_pages(&pdf).into_iter().next().flatten().unwrap();
        let map = map_page(&pdf, &info);
        let streams: Vec<_> = map
            .objects
            .iter()
            .map(|o| map.content.segment_of(o.op.end - 1).unwrap())
            .collect();
        assert_eq!(streams.len(), 2);
        assert_ne!(streams[0], streams[1], "两个对象还在各自的内容流里");
        assert_saved(lib, &session, &want);
    });
}

#[test]
fn a_drawn_shape_keeps_its_clip_when_moved_recolored_reordered_and_clipped_again() {
    with_lib(|lib| {
        let mut session = open(lib, sheet("q 0.5 g 10 10 20 20 re f Q"));
        let start = live(&session);
        let spec = |kind, from, to, fill| ShapeSpec {
            kind,
            from,
            to,
            radius: 0.0,
            fill,
            stroke: None,
            line_width: 1.0,
            dash: LineDash::Solid,
            opacity: 1.0,
        };
        let red = Some(Paint::Rgb([255, 0, 0]));
        let black = Some(Paint::Rgb([0, 0, 0]));
        // 画形状用的是显示坐标（左上角原点、y 向下）：方块在页面上是 40..140 × 40..140，椭圆是 60..180 × 60..180
        let (block, _) = session
            .insert_shape(0, &spec(ShapeKind::Rect, (40.0, 60.0), (140.0, 160.0), red))
            .unwrap();
        let (oval, _) = session
            .insert_shape(
                0,
                &spec(
                    ShapeKind::Ellipse,
                    (60.0, 20.0),
                    (180.0, 140.0),
                    black.clone(),
                ),
            )
            .unwrap();
        session.set_clip(&[block], Some(oval)).unwrap();
        let summary = |session: &mut Session<'_>| {
            objects(session)
                .into_iter()
                .find(|o| o.id == block)
                .unwrap()
        };
        let cut = summary(&mut session);
        assert!(cut.clipped && cut.outset.is_none());
        assert_rect(cut.bounds, [60.0, 60.0, 140.0, 140.0]);

        // 移动、缩放：剪切跟着走
        session
            .transform(&[block], Matrix::translation(20.0, -10.0))
            .unwrap();
        assert_rect(summary(&mut session).bounds, [80.0, 50.0, 160.0, 130.0]);
        session
            .transform(&[block], Matrix::scale(0.5, 0.5))
            .unwrap();
        assert_rect(summary(&mut session).bounds, [40.0, 25.0, 80.0, 65.0]);
        // 绕 (70, 55) 转 90°：剪切跟着转，转后的椭圆还是圆，看得见的范围是原来的转过去
        session
            .transform(
                &[block],
                Matrix {
                    a: 0.0,
                    b: 1.0,
                    c: -1.0,
                    d: 0.0,
                    e: 125.0,
                    f: -15.0,
                },
            )
            .unwrap();
        assert_rect(summary(&mut session).bounds, [60.0, 25.0, 100.0, 65.0]);
        session.undo().unwrap();
        session
            .set_fill_paint(&[block], Paint::Rgb([0, 0, 255]))
            .unwrap();
        assert!(summary(&mut session).clipped);
        assert_eq!(at(&live(&session), 70, 55), BLUE);

        // 再剪一次（页面上 0..60 × 0..60）：和原来的剪切一起起作用
        let (square, _) = session
            .insert_shape(
                0,
                &spec(ShapeKind::Rect, (0.0, 140.0), (60.0, 200.0), black),
            )
            .unwrap();
        session.set_clip(&[block], Some(square)).unwrap();
        assert_rect(summary(&mut session).bounds, [40.0, 25.0, 60.0, 60.0]);
        let kept = live(&session);
        assert_saved(lib, &session, &kept);
        session.delete(&[block]).unwrap();
        while session.can_undo() {
            session.undo().unwrap();
        }
        assert_eq!(live(&session).bgra(), start.bgra(), "一直撤到打开时");
        while session.can_redo() {
            session.redo().unwrap();
        }
        assert_eq!(objects(&mut session).len(), 1);
    });
}

#[test]
fn changing_the_order_of_a_clipped_object_keeps_its_clip() {
    with_lib(|lib| {
        let red = "q 1 0 0 rg 20 20 100 100 re f Q";
        let blue = "q 0 0 1 rg 60 60 100 100 re f Q";
        let shape = ellipse(90.0, 90.0, 50.0, 50.0);
        let content = format!("{red}\n{blue}\nq 0 G {shape} S Q");
        let mut session = open(lib, sheet(&content));
        let all = ids(&mut session);
        session.set_clip(&all[..1], Some(all[2])).unwrap();
        session.reorder(&all[..1], ZOrder::Front).unwrap();
        let want = format!("{blue}\nq {shape} W n {red} Q");
        assert_same(&live(&session), &rendered(lib, sheet(&want)), "调了层级");
        assert!(objects(&mut session)[1].clipped);
        assert_saved(lib, &session, &live(&session));
    });
}

#[test]
fn a_cropped_picture_is_restored_by_removing_its_clip() {
    with_lib(|lib| {
        let mut session = open(lib, sheet("q 80 0 0 80 40 40 cm /Im1 Do Q"));
        let before = live(&session);
        let picture_id = ids(&mut session)[0];
        session
            .crop_image(picture_id, Some([0.0, 0.0, 0.5, 1.0]))
            .unwrap();
        let cropped = objects(&mut session)[0].clone();
        assert!(cropped.cropped && cropped.clipped);
        session.set_clip(&[picture_id], None).unwrap();
        let restored = objects(&mut session)[0].clone();
        assert!(!restored.cropped && !restored.clipped);
        assert_same(&live(&session), &before, "整张图回来了");
    });
}

#[test]
fn the_summary_and_hit_testing_only_see_what_the_clip_shows() {
    with_lib(|lib| {
        let content = "q 0 0 20 20 re W n 1 0 0 rg 100 100 50 50 re f Q\n\
                       q 100 20 20 60 re W n 0 0 1 rg 80 20 80 60 re f Q";
        let mut session = open(lib, sheet(content));
        let summaries = objects(&mut session);
        assert!(summaries[0].clipped && !summaries[0].pickable, "整个剪没了");
        assert_rect(summaries[0].bounds, [100.0, 100.0, 150.0, 150.0]);
        assert!(summaries[1].clipped && summaries[1].pickable);
        assert_rect(summaries[1].bounds, [100.0, 20.0, 120.0, 80.0]);
        let top = |session: &mut Session<'_>, x, y| {
            session
                .hit_test(0, x, y, HitMode::Top)
                .unwrap()
                .first()
                .map(|o| o.id)
        };
        assert_eq!(top(&mut session, 90.0, 50.0), None, "剪掉的地方点不中");
        assert_eq!(top(&mut session, 110.0, 50.0), Some(summaries[1].id));
        assert_eq!(top(&mut session, 125.0, 125.0), None);
    });
}

#[test]
fn what_cannot_be_clipped_is_refused_and_nothing_changes() {
    with_lib(|lib| {
        let content = format!(
            "q 1 0 0 rg 20 20 60 60 re f Q\n\
             BT /F1 30 Tf 105 40 Td (ABC) Tj ET\n\
             q 30 100 m 90 100 l S Q\n\
             q 100 100 50 0 re S Q\n\
             q 0 0 20 20 re W n 10 10 30 30 re f Q\n\
             q 170 170 20 20 re f Q\n\
             q 0 G {} S Q",
            ellipse(60.0, 60.0, 30.0, 30.0)
        );
        let mut session = open(lib, sheet(&content));
        let code = ComponentSpec {
            kind: ComponentKind::Code128,
            content: "MAG123".to_owned(),
            size: 30.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        };
        let (code, _) = session.place_component(0, &code, (30.0, 60.0)).unwrap();
        let all = ids(&mut session);
        let [square, text, line, flat, clipped, far, shape] = all[..7] else {
            panic!("对象个数不对");
        };
        let before = live(&session);
        let version = session.version();
        let steps = session.history().entries.len();
        let cases: [(&[ObjectId], Option<ObjectId>, &str); 13] = [
            (&[square], Some(code), "组件不能用来当剪切的形状"),
            (&[], Some(shape), "没有要剪切的对象"),
            (&[square, square], Some(shape), "要剪切的对象里有重复的"),
            (
                &[square, shape],
                Some(shape),
                "用来剪切的形状不能同时是要剪切的对象",
            ),
            (&[square], Some(text), "用来剪切的要是一个形状（路径）"),
            (
                &[square],
                Some(line),
                "这个形状围不出面积（是一条线，或者宽、高几乎是零），没法用来剪切",
            ),
            (
                &[square],
                Some(flat),
                "这个形状围不出面积（是一条线，或者宽、高几乎是零），没法用来剪切",
            ),
            (
                &[square],
                Some(clipped),
                "这个形状本身带着剪切，先去掉它的剪切",
            ),
            (
                &[far],
                Some(shape),
                "有对象整个在形状外面，剪完就一点也看不见了",
            ),
            (
                &[square, far],
                Some(shape),
                "有对象整个在形状外面，剪完就一点也看不见了",
            ),
            (
                &[code],
                Some(shape),
                "条码、文本框这些组件改参数时会重新生成，剪切会丢掉，不能剪切",
            ),
            (
                &[code],
                None,
                "条码、文本框这些组件改参数时会重新生成，不能在这里去掉剪切",
            ),
            (&[square, text], None, "选中的对象都没有剪切"),
        ];
        for (targets, shape, want) in cases {
            match session.set_clip(targets, shape) {
                Err(EditError::Argument(message)) => assert_eq!(message, want),
                other => panic!("{want}：{other:?}"),
            }
        }
        assert_eq!(session.version(), version);
        assert_eq!(session.history().entries.len(), steps);
        assert_eq!(live(&session).bgra(), before.bgra());
    });
}

#[test]
fn a_copied_page_keeps_the_clips_and_they_can_still_be_removed() {
    with_lib(|lib| {
        let shapes = "q 1 0 0 rg 20 20 80 80 re f Q\nBT /F1 40 Tf 60 90 Td (ABC) Tj ET";
        let shape = ellipse(100.0, 100.0, 60.0, 60.0);
        let content = format!("{shapes}\nq 0 G {shape} S Q");
        let mut session = open(lib, file("", "", &[&[&content]]));
        clip_by_top(&mut session);
        let clipped = live(&session);
        let copy = session.extract_pages(&[0]).unwrap();
        assert_same(&rendered(lib, copy.clone()), &clipped, "导出的页");

        session
            .insert_document_pages(1, Arc::new(copy), None)
            .unwrap();
        let copied = |session: &Session<'_>| {
            let page = session.document().load_page(1).unwrap();
            page.render(RenderOptions::dpi(72.0)).unwrap()
        };
        assert_same(&copied(&session), &clipped, "复制出来的页");
        let listed = session.objects(1).unwrap();
        assert!(listed.iter().all(|object| object.clipped), "{listed:?}");
        let copies: Vec<ObjectId> = listed.iter().map(|object| object.id).collect();
        session.set_clip(&copies, None).unwrap();
        let whole = rendered(lib, file("", "", &[&[shapes]]));
        assert_same(&copied(&session), &whole, "复制出来的页去掉剪切");
        assert_same(&live(&session), &clipped, "原来的页不变");
    });
}

#[test]
fn a_clipped_object_keeps_its_clip_when_recolored_in_cmyk() {
    with_lib(|lib| {
        let shape = ellipse(100.0, 100.0, 60.0, 60.0);
        let content = format!("q 1 0 0 rg 20 20 80 80 re f Q\nq 0 G {shape} S Q");
        let mut session = open(lib, sheet(&content));
        let (targets, ..) = clip_by_top(&mut session);
        let magenta = Color {
            space: ColorSpace::Cmyk,
            components: vec![0.0, 1.0, 0.0, 0.0],
            id: None,
        };
        session
            .set_fill_paint(&targets, Paint::Other(magenta))
            .unwrap();
        assert!(objects(&mut session)[0].clipped);
        let want = format!("q {shape} W n 0 1 0 0 k 20 20 80 80 re f Q");
        let want = rendered(lib, sheet(&want));
        assert_same(&live(&session), &want, "改成 CMYK");
        assert_saved(lib, &session, &want);
    });
}

#[test]
fn a_rectangle_that_holds_the_whole_object_leaves_it_unclipped() {
    with_lib(|lib| {
        let content = "q 1 0 0 rg 20 20 60 60 re f Q\nq 0 G 10 10 180 180 re S Q";
        let mut session = open(lib, sheet(content));
        let (targets, ..) = clip_by_top(&mut session);
        let listed = objects(&mut session);
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].clipped, "{listed:?}");
        assert_rect(listed[0].bounds, [20.0, 20.0, 80.0, 80.0]);
        let want = rendered(lib, sheet("q 1 0 0 rg 20 20 60 60 re f Q"));
        assert_same(&live(&session), &want, "和没剪一样");
        assert_saved(lib, &session, &want);
        match session.set_clip(&targets, None) {
            Err(EditError::Argument(message)) => assert_eq!(message, "选中的对象都没有剪切"),
            other => panic!("{other:?}"),
        }
    });
}

#[test]
fn the_overlay_backdrop_is_locked() {
    with_lib(|lib| {
        let content = format!(
            "/MagPDF << /Role (OverlayBackground) >> BDC q 40 20 30 30 re W n 20 20 60 60 re f Q EMC\n\
             q 1 0 0 rg 20 20 80 80 re f Q\n\
             q 0 G {} S Q",
            ellipse(50.0, 50.0, 25.0, 25.0)
        );
        let mut session = open(lib, sheet(&content));
        let all = ids(&mut session);
        let [backdrop, block, shape] = all[..] else {
            panic!("对象个数不对");
        };
        for (targets, shape) in [
            (&[backdrop, block][..], Some(shape)),
            (&[block], Some(backdrop)),
            (&[backdrop], None),
        ] {
            let refused = session.set_clip(targets, shape);
            assert!(matches!(refused, Err(EditError::Locked)), "{refused:?}");
        }
        assert_eq!(session.version(), 0);
    });
}

#[test]
fn text_used_as_a_clip_is_left_alone() {
    with_lib(|lib| {
        let content = format!(
            "q BT /F1 60 Tf 7 Tr 20 80 Td (AB) Tj ET 1 0 0 rg 0 0 150 150 re f Q\n\
             q 0 G {} S Q",
            ellipse(60.0, 100.0, 50.0, 50.0)
        );
        let mut session = open(lib, sheet(&content));
        let all = ids(&mut session);
        let [glyphs, block, shape] = all[..] else {
            panic!("对象个数不对");
        };
        let refused = |result: crate::edit::Result<Change>| match result {
            Err(EditError::Argument(message)) => message,
            other => panic!("应当拒绝：{other:?}"),
        };
        assert_eq!(
            refused(session.set_clip(&[glyphs], Some(shape))),
            "当剪切用的文字（渲染模式 4–7）不能改它的剪切"
        );
        assert_eq!(
            refused(session.set_clip(&[block], Some(shape))),
            "对象的剪切里有文字，不能再剪切"
        );
        assert_eq!(
            refused(session.set_clip(&[block], None)),
            "剪切里有文字，这种剪切去不掉"
        );
        assert_eq!(session.version(), 0);
    });
}

#[test]
fn objects_on_different_pages_and_pages_that_only_take_additions_are_refused() {
    with_lib(|lib| {
        let square = "q 1 0 0 rg 20 20 60 60 re f Q";
        let shape = format!("q 0 G {} S Q", ellipse(50.0, 50.0, 25.0, 25.0));
        let both = format!("{square}\n{shape}");
        let mut session = open(lib, file("", "", &[&[&both], &[square]]));
        let first = ids(&mut session);
        let other = session.objects(1).unwrap()[0].id;
        for (targets, outline, want) in [
            (
                [first[0], other].as_slice(),
                Some(first[1]),
                "要剪切的对象要和形状在同一页上",
            ),
            (&[first[0], other], None, "要去掉剪切的对象要在同一页上"),
        ] {
            match session.set_clip(targets, outline) {
                Err(EditError::Argument(message)) => assert_eq!(message, want),
                result => panic!("{want}：{result:?}"),
            }
        }

        // 两页共用一条内容流：原有的对象改不了，新画的可以
        let bytes = file("", "", &[&[&both], &[square]]);
        let text = String::from_utf8(bytes).unwrap();
        // 第二页的内容流换成第一页的那一条（对象 9）
        let shared = text.replacen("/Contents 11 0 R", "/Contents 9 0 R ", 1);
        assert_ne!(text, shared);
        let mut session = open(lib, shared.into_bytes());
        let original = ids(&mut session);
        let refused = session.set_clip(&original[..1], Some(original[1]));
        assert!(
            matches!(refused, Err(EditError::PageNotEditable { .. })),
            "{refused:?}"
        );
        let spec = |kind, from, to| ShapeSpec {
            kind,
            from,
            to,
            radius: 0.0,
            fill: Some(Paint::Rgb([0, 255, 0])),
            stroke: None,
            line_width: 1.0,
            dash: LineDash::Solid,
            opacity: 1.0,
        };
        // 显示坐标：页面上是 100..160 × 100..160
        let (block, _) = session
            .insert_shape(0, &spec(ShapeKind::Rect, (100.0, 40.0), (160.0, 100.0)))
            .unwrap();
        let (oval, _) = session
            .insert_shape(0, &spec(ShapeKind::Ellipse, (100.0, 40.0), (160.0, 100.0)))
            .unwrap();
        session.set_clip(&[block], Some(oval)).unwrap();
        let after = live(&session);
        assert_eq!(at(&after, 102, 102), WHITE);
        assert_eq!(at(&after, 130, 130), [0, 255, 0]);
        assert_saved(lib, &session, &after);
    });
}

#[test]
fn a_failed_check_puts_everything_back() {
    with_lib(|lib| {
        let content = format!(
            "q 40 20 30 30 re W n 1 0 0 rg 10 20 60 60 re f Q\n\
             BT /F1 30 Tf 105 40 Td (ABC) Tj ET\n\
             q 0 G {} S Q",
            ellipse(100.0, 50.0, 60.0, 30.0)
        );
        let mut session = open(lib, sheet(&content));
        let before = live(&session);
        let all = ids(&mut session);
        FAIL_CHECK.set(true);
        let clip = session.set_clip(&all[..2], Some(all[2]));
        let removed = session.set_clip(&all[..1], None);
        FAIL_CHECK.set(false);
        for result in [clip, removed] {
            match result {
                Err(EditError::Argument(message)) => {
                    assert_eq!(message, "改完对不上原来的样子，外观会变，没有改");
                }
                other => panic!("应当拒绝：{other:?}"),
            }
        }
        assert_eq!(session.version(), 0);
        assert_eq!(ids(&mut session), all);
        assert_eq!(live(&session).bgra(), before.bgra());
        let saved = session.save_full().unwrap();
        assert_same(
            &picture(&Document::load_shared(lib, saved.bytes, None).unwrap()),
            &before,
            "存出来和打开时一样",
        );
    });
}

#[test]
fn clipping_and_unclipping_over_and_over_does_not_pile_up_copies() {
    with_lib(|lib| {
        let resources = "/ExtGState << /D0 << /ca 0.5 >> >>";
        let content = "q /D0 gs 1 0 0 rg 20 20 60 60 re f Q\n\
                       BT /F1 30 Tf 40 130 Td (ABC) Tj ET\n\
                       q 60 0 0 60 100 20 cm /Im1 Do Q\n\
                       q 1 0 0 1 120 120 cm /Fm0 Do Q";
        let mut bytes = file("", resources, &[&[content]]);
        let want = rendered(lib, bytes.clone());
        let mut sizes = Vec::new();
        for _ in 0..3 {
            let mut session = open(lib, bytes);
            let targets = ids(&mut session);
            let oval = ShapeSpec {
                kind: ShapeKind::Ellipse,
                from: (10.0, 10.0),
                to: (190.0, 190.0),
                radius: 0.0,
                fill: Some(Paint::Rgb([0, 0, 0])),
                stroke: None,
                line_width: 1.0,
                dash: LineDash::Solid,
                opacity: 1.0,
            };
            let (shape, _) = session.insert_shape(0, &oval).unwrap();
            session.set_clip(&targets, Some(shape)).unwrap();
            session.set_clip(&targets, None).unwrap();
            assert_same(&live(&session), &want, "剪了又去掉");
            let saved = session.save_full().unwrap();
            assert_eq!(count(&saved.bytes, b"Subtype", b"Image"), 1);
            assert_eq!(count(&saved.bytes, b"Type", b"Font"), 1);
            // 资源里没用到的表单 PDFium 写页面内容时去掉了，剩 `/Fm0` 一个
            assert_eq!(count(&saved.bytes, b"Subtype", b"Form"), 1);
            sizes.push(saved.bytes.len());
            bytes = saved.bytes.as_ref().clone();
        }
        assert!(sizes[2] <= sizes[0] + 512, "文件越存越大：{sizes:?}");
    });
}

/// 低分辨率、花色密的图放得很大、还转过：PDFium 按剪切的范围取样，剪切边附近颜色会差一点，不能因此拒绝。
#[test]
fn coarse_and_rotated_pictures_are_clipped_and_unclipped() {
    with_lib(|lib| {
        let palette = ["ff0000", "00ff00", "0000ff", "ffff00", "000000"];
        let mut pixels: String = (0..16 * 16)
            .map(|i| palette[(i / 16 * 7 + i % 16 * 3) % palette.len()])
            .collect();
        pixels.push('>');
        let noise = stream(
            "/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Interpolate true /Filter /ASCIIHexDecode",
            &pixels,
        );
        // 一张转了 30°，一张正着；另有一张不剪切，一部分压在形状外框的边上
        let targets = "q 103.92 60 -60 103.92 90 10 cm /X8 Do Q\n\
                       q 120 0 0 120 10 70 cm /X8 Do Q";
        let other = "q 50 0 0 50 140 140 cm /X8 Do Q";
        let shape = ellipse(100.0, 100.0, 62.0, 58.0);
        let content = format!("{targets}\nq 0 G {shape} S Q\n{other}");
        let mut session = open(
            lib,
            file_with("", "", std::slice::from_ref(&noise), &[&[&content]]),
        );
        let before = live(&session);
        let all = ids(&mut session);
        session.set_clip(&all[..2], Some(all[2])).unwrap();
        let want = format!("q {shape} W n {targets} Q\n{other}");
        let want = file_with("", "", std::slice::from_ref(&noise), &[&[&want]]);
        let after = live(&session);
        assert_same(&after, &rendered(lib, want), "剪切后");
        assert_eq!(at(&after, 150, 190), at(&before, 150, 190), "没选的图照旧");
        session.set_clip(&all[..2], None).unwrap();
        let want = format!("{targets}\n{other}");
        let want = file_with("", "", &[noise], &[&[&want]]);
        assert_same(&live(&session), &rendered(lib, want), "去掉剪切");
    });
}

#[test]
fn spot_colors_blend_modes_and_marked_content_come_through() {
    with_lib(|lib| {
        let extra = [
            "[/Separation /Spot /DeviceCMYK 9 0 R]".to_owned(),
            "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 1 1 0] /N 1 >>".to_owned(),
            "<< /Type /ExtGState /ca 0.6 /BM /Multiply >>".to_owned(),
            "<< /Type /OCG /Name (label) >>".to_owned(),
        ];
        let resources = "/ColorSpace << /CS0 8 0 R >> /ExtGState << /G1 10 0 R >> /Properties << \
                         /oc1 11 0 R >>";
        let shapes = "/P <</MCID 0>> BDC q /CS0 cs 0.8 scn 20 20 80 80 re f Q EMC\n\
                      q 0.2 0.4 0.6 0.1 k 60 60 80 80 re f Q\n\
                      q /G1 gs 0 0 1 rg 100 100 80 80 re f Q\n\
                      /OC /oc1 BDC q 4 w 0.5 G 30 120 60 60 re S Q EMC";
        let shape = ellipse(100.0, 100.0, 66.0, 66.0);
        let content = format!("{shapes}\nq 0 G {shape} S Q");
        let mut session = open(lib, file_with("", resources, &extra, &[&[&content]]));
        let before = live(&session);
        clip_by_top(&mut session);
        let want = format!("q {shape} W n\n{shapes}\nQ");
        let want = rendered(lib, file_with("", resources, &extra, &[&[&want]]));
        assert_same(&live(&session), &want, "剪切后");
        assert_saved(lib, &session, &want);
        let saved = session.save_full().unwrap();
        let pdf = PdfDocument::load_shared(Arc::clone(&saved.bytes)).unwrap();
        let info = walk_pages(&pdf).into_iter().next().flatten().unwrap();
        let map = map_page(&pdf, &info);
        let data = String::from_utf8_lossy(&map.content.data);
        for mark in ["/MCID 0", "/OC /"] {
            assert!(data.contains(mark), "{mark} 还在：{data}");
        }
        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销");
    });
}

/// 同一段标记内容里只剪一部分对象：标记照旧，那一段还是一段，里层按页面资源名字写的那层也在。
#[test]
fn marked_content_shared_with_untouched_objects_stays_one_section() {
    with_lib(|lib| {
        let figure = ["<< /MCID 1 >>".to_owned()];
        let resources = "/Properties << /Prop1 8 0 R >>";
        let red = "1 0 0 rg 20 20 60 40 re f";
        let blue = "0 0 1 rg 100 20 60 40 re f";
        let marked = |red: &str, blue: &str| {
            format!(
                "/Div <</MCID 0>> BDC\n{red}\n/Figure /Prop1 BDC\n{blue}\nEMC\n\
                 0 1 0 rg 20 120 60 40 re f\nEMC"
            )
        };
        let page = |content: &str| file_with("", resources, &figure, &[&[content]]);
        let shape = ellipse(100.0, 100.0, 66.0, 66.0);
        let mut session = open(
            lib,
            page(&format!("{}\nq 0 G {shape} S Q", marked(red, blue))),
        );
        let marks = |session: &Session<'_>| -> Vec<Vec<String>> {
            let page = session.document().load_page(0).unwrap();
            (0..page.object_count())
                .map(|z| page.object(z).unwrap().mark_names())
                .collect()
        };
        // 存出来的内容流里两层标记各开了几次
        let sections = |session: &Session<'_>| {
            let saved = session.save_full().unwrap();
            let pdf = PdfDocument::load_shared(saved.bytes).unwrap();
            let info = walk_pages(&pdf).into_iter().next().flatten().unwrap();
            let map = map_page(&pdf, &info);
            let data = String::from_utf8_lossy(&map.content.data);
            ["/Div", "/Figure"].map(|tag| data.matches(tag).count())
        };
        let before = live(&session);
        let all = ids(&mut session);
        let (targets, shape_id) = (&all[..2], all[3]);
        let expected = [vec!["Div"], vec!["Div", "Figure"], vec!["Div"]];

        session.set_clip(targets, Some(shape_id)).unwrap();
        let cut = |object: &str| format!("q {shape} W n {object} Q");
        let want = rendered(lib, page(&marked(&cut(red), &cut(blue))));
        assert_same(&live(&session), &want, "剪切后");
        assert_saved(lib, &session, &want);
        assert_eq!(marks(&session), expected);
        assert_eq!(sections(&session), [1, 1]);

        session.set_clip(targets, None).unwrap();
        assert_eq!(marks(&session), expected);
        assert_eq!(sections(&session), [1, 1]);

        session.undo().unwrap();
        session.undo().unwrap();
        assert_eq!(live(&session).bgra(), before.bgra(), "撤销");
        assert_eq!(sections(&session), [1, 1]);
    });
}

/// 几千个对象一起套形状、去掉剪切花多少时间。
#[test]
#[ignore = "量耗时用：cargo test -p magpdf-engine --release set_clip -- --ignored --nocapture"]
fn clipping_thousands_of_objects_at_once() {
    with_lib(|lib| {
        let oval = ellipse(100.0, 100.0, 95.0, 95.0);
        for count in [1_000u32, 3_000] {
            let squares: String = (0..count)
                .map(|i| format!("{} {} 1.5 1.5 re f\n", i % 60 * 2 + 40, i / 60 * 2 + 40))
                .collect();
            for (what, content) in [
                ("椭圆剪切", format!("q {oval} W n\n{squares}Q")),
                ("矩形剪切", format!("q 41 41 100 100 re W n\n{squares}Q")),
            ] {
                let mut session = open(lib, sheet(&content));
                let all = ids(&mut session);
                let start = std::time::Instant::now();
                let removed = session.set_clip(&all, None);
                println!(
                    "{count} 个对象去掉{what}：{:?}（{}）",
                    start.elapsed(),
                    removed.map_or_else(|e| e.to_string(), |_| "成功".to_owned())
                );
            }
            let mut session = open(lib, sheet(&squares));
            let all = ids(&mut session);
            let circle = ShapeSpec {
                kind: ShapeKind::Ellipse,
                from: (5.0, 5.0),
                to: (195.0, 195.0),
                radius: 0.0,
                fill: Some(Paint::Rgb([0, 0, 0])),
                stroke: None,
                line_width: 1.0,
                dash: LineDash::Solid,
                opacity: 1.0,
            };
            let (shape, _) = session.insert_shape(0, &circle).unwrap();
            let start = std::time::Instant::now();
            let clipped = session.set_clip(&all, Some(shape));
            println!(
                "{count} 个对象套椭圆：{:?}（{}）",
                start.elapsed(),
                clipped.map_or_else(|e| e.to_string(), |_| "成功".to_owned())
            );
        }
    });
}

/// 一页一万个对象：列对象时读剪切花多少时间。
#[test]
#[ignore = "量耗时用：cargo test -p magpdf-engine --release set_clip -- --ignored --nocapture"]
fn listing_many_clipped_objects_stays_quick() {
    with_lib(|lib| {
        for clipped in [false, true] {
            let mut content = String::new();
            for i in 0..10_000u32 {
                let (x, y) = (i % 100 * 2, i / 100 * 2);
                let clip = if clipped {
                    format!("{} W n ", ellipse(x as f32 + 1.0, y as f32 + 1.0, 1.0, 1.0))
                } else {
                    String::new()
                };
                content.push_str(&format!("q {clip}{x} {y} 1.5 1.5 re f Q\n"));
            }
            let mut session = open(lib, sheet(&content));
            let start = std::time::Instant::now();
            let count = objects(&mut session).len();
            let first = start.elapsed();
            let start = std::time::Instant::now();
            objects(&mut session);
            let again = start.elapsed();
            let page = session.document().load_page(0).unwrap();
            let start = std::time::Instant::now();
            let mut cache = pdfium_sys::ClipBoxes::default();
            let boxes = page
                .objects()
                .filter_map(|o| o.clip_box(&mut cache))
                .count();
            let reading = start.elapsed();
            println!(
                "剪切 {clipped}：{count} 个对象，列对象 {first:?}、{again:?}，其中读剪切外框 {reading:?}（{boxes} \
                 个有剪切）"
            );
        }
    });
}
