//! 形状工具和路径外观的测试。

use magpdf_content::PdfDocument;
use magpdf_content::map::ops::compare_pages;
use magpdf_content::map::{PageMap, map_page};
use magpdf_content::pdf::object::PdfObject;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::{LineDash, ShapeKind};
use pdfium_sys::{
    Bitmap, Document, FillMode, Library, LineCap, Matrix, ObjectKind, PathSegment, Rect,
    RenderOptions, Rgba, SaveFlags, SegmentKind,
};

use super::*;
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::repaint::key_of;
use crate::edit::{EditError, HitMode, ObjectStyle, ObjectSummary, Session};

const RED: [u8; 3] = [220, 30, 30];
const GREEN: [u8; 3] = [20, 160, 40];
const BLUE: [u8; 3] = [30, 30, 220];
const BLACK: [u8; 3] = [0, 0, 0];

// ---- 纯几何 ----

fn xy(segments: &[PathSegment]) -> Vec<(f32, f32)> {
    segments.iter().map(|s| (s.x, s.y)).collect()
}

fn move_line(to: (f32, f32)) -> Vec<PathSegment> {
    let mut line = Outline::default();
    line.push(SegmentKind::MoveTo, (0.0, 0.0));
    line.push(SegmentKind::LineTo, to);
    line.0
}

fn near(a: f32, b: f32) -> bool {
    (a - b).abs() < 1e-3
}

#[test]
fn a_drag_in_any_direction_outlines_the_same_shape() {
    for kind in [ShapeKind::Rect, ShapeKind::RoundRect, ShapeKind::Ellipse] {
        let down_right = outline(kind, (40.0, 30.0), (100.0, 80.0), 5.0);
        for (from, to) in [
            ((100.0, 80.0), (40.0, 30.0)),
            ((100.0, 30.0), (40.0, 80.0)),
            ((40.0, 80.0), (100.0, 30.0)),
        ] {
            assert_eq!(outline(kind, from, to, 5.0), down_right, "{kind:?}");
        }
        assert!(down_right.last().is_some_and(|s| s.close), "{kind:?}");
    }
    let rect = outline(ShapeKind::Rect, (100.0, 80.0), (40.0, 30.0), 5.0);
    assert_eq!(
        xy(&rect),
        [(40.0, 30.0), (100.0, 30.0), (100.0, 80.0), (40.0, 80.0)]
    );
    // 直线的两头照给的顺序
    let line = outline(ShapeKind::Line, (100.0, 80.0), (40.0, 30.0), 0.0);
    assert_eq!(xy(&line), [(100.0, 80.0), (40.0, 30.0)]);
    assert!(!line[1].close);
    // 椭圆：一个起点、四段曲线，端点是四个边的中点
    let ellipse = outline(ShapeKind::Ellipse, (0.0, 0.0), (60.0, 20.0), 0.0);
    let ends: Vec<(f32, f32)> = xy(&ellipse).into_iter().step_by(3).collect();
    assert_eq!(
        ends,
        [
            (60.0, 10.0),
            (30.0, 20.0),
            (0.0, 10.0),
            (30.0, 0.0),
            (60.0, 10.0)
        ]
    );
}

#[test]
fn the_corner_radius_is_at_most_half_the_short_side() {
    // 半径远超短边一半：按 10 算，短边上没有直的一段
    let round = outline(ShapeKind::RoundRect, (0.0, 0.0), (60.0, 20.0), 100.0);
    assert_eq!(
        round,
        outline(ShapeKind::RoundRect, (0.0, 0.0), (60.0, 20.0), 10.0)
    );
    assert_eq!(
        round
            .iter()
            .filter(|s| s.kind == SegmentKind::LineTo)
            .count(),
        2
    );
    assert_eq!(
        round
            .iter()
            .filter(|s| s.kind == SegmentKind::BezierTo)
            .count(),
        12
    );
    assert_eq!((round[0].x, round[0].y), (10.0, 0.0));
    let xs = round.iter().map(|s| s.x);
    assert!(near(xs.clone().fold(f32::MIN, f32::max), 60.0));
    assert!(near(xs.fold(f32::MAX, f32::min), 0.0));
    // 半径 0 的圆角矩形就是矩形
    assert_eq!(
        outline(ShapeKind::RoundRect, (0.0, 0.0), (60.0, 20.0), 0.0),
        outline(ShapeKind::Rect, (0.0, 0.0), (60.0, 20.0), 0.0)
    );
}

#[test]
fn the_width_seen_on_a_scaled_path_depends_on_its_direction() {
    let stretched = Matrix {
        a: 2.0,
        d: 4.0,
        ..Matrix::IDENTITY
    };
    // 水平线：垂直方向放大 4 倍；竖直线：放大 2 倍
    assert!(near(
        width_scale(stretched, &move_line((40.0, 0.0))).unwrap(),
        4.0
    ));
    assert!(near(
        width_scale(stretched, &move_line((0.0, 40.0))).unwrap(),
        2.0
    ));
    let rect = outline(ShapeKind::Rect, (0.0, 0.0), (10.0, 5.0), 0.0);
    assert!(near(width_scale(stretched, &rect).unwrap(), 8f32.sqrt()));
    let flat = Matrix {
        a: 0.0,
        d: 0.0,
        ..Matrix::IDENTITY
    };
    assert_eq!(width_scale(flat, &rect), None);
    // 只转不缩的不算缩放
    let (sin, cos) = 30f32.to_radians().sin_cos();
    let turned = Matrix {
        a: cos,
        b: sin,
        c: -sin,
        d: cos,
        e: 5.0,
        f: 7.0,
    };
    assert!(keeps_lengths(turned) && keeps_lengths(Matrix::translation(3.0, 4.0)));
    assert!(keeps_lengths(Matrix::scale(-1.0, 1.0)), "镜像");
    assert!(!keeps_lengths(Matrix::scale(1.01, 1.0)));
    assert!(!keeps_lengths(Matrix {
        c: 0.5,
        ..Matrix::IDENTITY
    }));
}

#[test]
fn only_the_patterns_we_write_are_recognised() {
    assert_eq!(classify_dash(&[], 0.0, LineCap::Butt, 2.0), LineDash::Solid);
    assert_eq!(
        classify_dash(&[8.0, 4.0], 0.0, LineCap::Butt, 2.0),
        LineDash::Dashed
    );
    assert_eq!(
        classify_dash(&[0.0, 4.0], 0.0, LineCap::Round, 2.0),
        LineDash::Dotted
    );
    for (pattern, phase, cap) in [
        (&[8.0, 4.0][..], 1.0, LineCap::Butt),
        (&[8.0, 4.0], 0.0, LineCap::Round),
        (&[0.0, 4.0], 0.0, LineCap::Butt),
        (&[8.0, 3.0], 0.0, LineCap::Butt),
        (&[3.0], 0.0, LineCap::Butt),
    ] {
        assert_eq!(
            classify_dash(pattern, phase, cap, 2.0),
            LineDash::Custom,
            "{pattern:?} {phase} {cap:?}"
        );
    }
    // 很细的线按看到的 0.1 pt 算长短
    assert!(near(dash_unit(0.0, 1.0), 0.1));
    assert!(near(dash_unit(0.02, 4.0), 0.025));
    assert!(near(dash_unit(2.0, 1.0), 2.0));
}

// ---- 在会话里 ----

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

/// 一份单页 PDF：页面 200×300 pt，`page` 是页面字典里另外的条目，`resources` 是资源字典里面的内容，
/// `objects` 从 4 号起编号，最后是内容流 `content`（空的就不写 `/Contents`）。
fn pdf(page: &str, resources: &str, objects: &[Vec<u8>], content: &str) -> Vec<u8> {
    let contents = if content.is_empty() {
        String::new()
    } else {
        format!("/Contents {} 0 R", 4 + objects.len())
    };
    let mut all = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] {contents} \
             /Resources << {resources} >> {page} >>"
        )
        .into_bytes(),
    ];
    all.extend_from_slice(objects);
    if !content.is_empty() {
        all.push(stream("", content.as_bytes()));
    }
    build_pdf(&all)
}

fn blank() -> Vec<u8> {
    pdf("", "", &[], "")
}

fn spec(kind: ShapeKind, from: (f32, f32), to: (f32, f32)) -> ShapeSpec {
    ShapeSpec {
        kind,
        from,
        to,
        radius: 0.0,
        fill: None,
        stroke: Some(BLACK.into()),
        line_width: 1.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    }
}

fn rgba([r, g, b]: [u8; 3], a: u8) -> Option<Rgba> {
    Some(Rgba { r, g, b, a })
}

/// 期望读出来的样子：填充、描边（带 alpha）、线宽、线型、不透明度。
fn expected(
    fill: Option<Rgba>,
    stroke: Option<Rgba>,
    line: Option<(f32, LineDash)>,
    opacity: f32,
) -> ObjectStyle {
    ObjectStyle {
        fill,
        stroke,
        line_width: line.map(|(width, _)| width),
        dash: line.map(|(_, dash)| dash),
        opacity: Some(opacity),
        blend_mode: Some(magpdf_ipc::messages::BlendMode::Normal),
    }
}

/// 摘要里的外框是图形本身的，不含线宽；拖控制点照它算缩放，粗线也正好对上。
#[test]
fn the_box_of_a_drawn_shape_leaves_the_stroke_out() {
    with_session(blank(), |_, session| {
        for kind in [ShapeKind::Rect, ShapeKind::RoundRect, ShapeKind::Ellipse] {
            let mut thick = spec(kind, (20.0, 30.0), (80.0, 70.0));
            thick.line_width = 8.0;
            thick.radius = 10.0;
            let (id, _) = session.insert_shape(0, &thick).unwrap();
            let before = summary(session, id);
            let frame = before.bounds.unwrap();
            assert!((frame.width() - 60.0).abs() < 0.01, "{kind:?} {frame:?}");
            assert!((frame.height() - 40.0).abs() < 0.01, "{kind:?} {frame:?}");
            assert!(before.outset.unwrap() >= 4.0, "{kind:?} {before:?}");

            // 左边不动，宽放大一倍：左边还在原处，右边正好到新的地方
            let double = Matrix {
                a: 2.0,
                b: 0.0,
                c: 0.0,
                d: 1.0,
                e: -frame.left,
                f: 0.0,
            };
            session.transform(&[id], double).unwrap();
            let after = summary(session, id);
            let wide = after.bounds.unwrap();
            assert!((wide.left - frame.left).abs() < 0.01, "{kind:?} {wide:?}");
            assert!((wide.width() - 120.0).abs() < 0.02, "{kind:?} {wide:?}");
            assert_eq!(style(session, id).line_width, Some(8.0));

            // 转 45°：外框贴着图形，不是贴着控制点
            let (sin, cos) = std::f32::consts::FRAC_PI_4.sin_cos();
            let turn = Matrix {
                a: cos,
                b: sin,
                c: -sin,
                d: cos,
                e: 0.0,
                f: 0.0,
            };
            session.transform(&[id], turn).unwrap();
            let turned = summary(session, id).bounds.unwrap();
            let expected = match kind {
                ShapeKind::Ellipse => 60.0f32.hypot(20.0) * std::f32::consts::SQRT_2,
                _ => (120.0 + 40.0) * std::f32::consts::FRAC_1_SQRT_2,
            };
            let slack = if kind == ShapeKind::RoundRect {
                20.0
            } else {
                0.2
            };
            assert!(
                turned.width() <= expected + 0.2 && turned.width() >= expected - slack,
                "{kind:?} {turned:?}，应有 {expected}"
            );
        }

        // 横线的高是 0，但点在线的边缘也选得中；只填充的没有伸出来的部分
        let mut line = spec(ShapeKind::Line, (20.0, 50.0), (80.0, 50.0));
        line.line_width = 10.0;
        let (id, _) = session.insert_shape(0, &line).unwrap();
        let summed = summary(session, id);
        let frame = summed.bounds.unwrap();
        assert_eq!(frame.top, frame.bottom);
        assert!(summed.outset.unwrap() >= 5.0);
        let hits = session
            .hit_test(0, 50.0, frame.top + 4.0, HitMode::Top)
            .unwrap();
        assert_eq!(hits[0].id, id);
        let mut plain = spec(ShapeKind::Rect, (20.0, 30.0), (80.0, 70.0));
        plain.stroke = None;
        plain.fill = Some([255, 0, 0].into());
        let (id, _) = session.insert_shape(0, &plain).unwrap();
        assert_eq!(summary(session, id).outset, None);
    });
}

fn style(session: &mut Session<'_>, id: ObjectId) -> ObjectStyle {
    session.style(id).unwrap()
}

fn ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session.objects(0).unwrap().iter().map(|o| o.id).collect()
}

fn summary(session: &mut Session<'_>, id: ObjectId) -> ObjectSummary {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .find(|o| o.id == id)
        .unwrap()
}

/// 对象现在的矩阵、路径点、虚线、线帽、存的线宽（逐位比较撤销之后是不是原样）。
type Geometry = (
    Matrix,
    Vec<PathSegment>,
    (Vec<f32>, f32),
    Option<LineCap>,
    f32,
);

fn geometry(session: &mut Session<'_>, id: ObjectId) -> Geometry {
    let (page, z) = session.locate(id).unwrap();
    let page_obj = session.doc.keep_page(page).unwrap();
    let object = page_obj.object(z).unwrap();
    (
        object.matrix().unwrap(),
        object.path_segments().unwrap(),
        object.dash().unwrap(),
        object.line_cap(),
        object.stroke_width().unwrap(),
    )
}

fn live(session: &mut Session<'_>) -> Bitmap {
    session
        .page(0)
        .unwrap()
        .render(RenderOptions::dpi(72.0))
        .unwrap()
}

fn reopened(lib: &Library, session: &Session<'_>) -> Bitmap {
    let saved = session.save_full().unwrap();
    let doc = Document::load_shared(lib, saved.bytes, None).unwrap();
    doc.page(0)
        .unwrap()
        .render(RenderOptions::dpi(72.0))
        .unwrap()
}

/// 72 dpi 的画面上显示坐标 `(x, y)` 处的颜色（RGB）。
fn pixel(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 3] {
    let [b, g, r, _] = bitmap.pixel(x, y);
    [r, g, b]
}

fn map_of(bytes: &[u8]) -> PageMap {
    let pdf = PdfDocument::load(bytes.to_vec()).unwrap();
    let info = walk_pages(&pdf).remove(0).unwrap();
    let map = map_page(&pdf, &info);
    assert!(map.blocked.is_none(), "{:?}", map.blocked);
    map
}

fn saved_map(session: &Session<'_>) -> PageMap {
    map_of(&session.save_full().unwrap().bytes)
}

#[test]
fn a_shape_lands_where_it_was_dragged_on_every_page_rotation() {
    for rotation in [0, 90, 180, 270] {
        let page = format!("/CropBox [20 30 180 270] /Rotate {rotation}");
        with_session(pdf(&page, "", &[], ""), |lib, session| {
            // 从右下往左上拖
            let mut rect = spec(ShapeKind::Rect, (100.0, 90.0), (40.0, 30.0));
            (rect.fill, rect.stroke) = (Some(RED.into()), None);
            let (id, change) = session.insert_shape(0, &rect).unwrap();
            assert_eq!(change.pages[0].added, [id]);
            let found = summary(session, id);
            assert!(found.added && found.kind == ObjectKind::Path && found.component.is_none());
            for bitmap in [live(session), reopened(lib, session)] {
                for (x, y) in [(70, 60), (41, 31), (98, 88), (41, 88), (98, 31)] {
                    assert_eq!(pixel(&bitmap, x, y), RED, "/Rotate {rotation} ({x}, {y})");
                }
                for (x, y) in [(38, 60), (102, 60), (70, 28), (70, 92)] {
                    assert_eq!(
                        pixel(&bitmap, x, y),
                        [255; 3],
                        "/Rotate {rotation} ({x}, {y})"
                    );
                }
            }
            // 重开认得是画的
            let saved = session.save_full().unwrap().bytes;
            let doc = Document::load_shared(lib, saved, None).unwrap();
            assert!(doc.page(0).unwrap().object(0).unwrap().has_mark(SHAPE_MARK));
        });
    }
}

#[test]
fn shapes_get_the_style_that_was_asked_for() {
    with_session(blank(), |_, session| {
        let cases = [
            (
                ShapeKind::Rect,
                Some(RED),
                Some(BLUE),
                4.0,
                LineDash::Solid,
                1.0,
            ),
            (
                ShapeKind::RoundRect,
                Some(RED),
                None,
                1.0,
                LineDash::Solid,
                0.5,
            ),
            (
                ShapeKind::Ellipse,
                None,
                Some(BLACK),
                3.0,
                LineDash::Dashed,
                1.0,
            ),
            // 直线只有描边：给了填充色也不填
            (
                ShapeKind::Line,
                Some(RED),
                Some(BLACK),
                2.0,
                LineDash::Dotted,
                1.0,
            ),
        ];
        for (i, (kind, fill, stroke, width, dash, opacity)) in cases.into_iter().enumerate() {
            let top = 10.0 + 60.0 * i as f32;
            let mut shape = spec(kind, (10.0, top), (90.0, top + 40.0));
            (shape.fill, shape.stroke) = (fill.map(Paint::from), stroke.map(Paint::from));
            (shape.line_width, shape.dash, shape.opacity) = (width, dash, opacity);
            shape.radius = 5.0;
            let (id, _) = session.insert_shape(0, &shape).unwrap();
            let alpha = if opacity < 1.0 { 128 } else { 255 };
            let fill = if kind == ShapeKind::Line { None } else { fill };
            assert_eq!(
                style(session, id),
                expected(
                    fill.and_then(|c| rgba(c, alpha)),
                    stroke.and_then(|c| rgba(c, alpha)),
                    stroke.map(|_| (width, dash)),
                    opacity
                ),
                "{kind:?}"
            );
        }
        let labels: Vec<String> = session
            .history()
            .entries
            .into_iter()
            .map(|e| e.label)
            .collect();
        assert_eq!(labels, ["画矩形", "画圆角矩形", "画椭圆", "画直线"]);
    });
}

#[test]
fn shapes_that_cannot_be_drawn_are_refused() {
    with_session(blank(), |_, session| {
        let good = spec(ShapeKind::Rect, (10.0, 10.0), (50.0, 40.0));
        let bad = [
            ShapeSpec {
                stroke: None,
                ..good.clone()
            },
            ShapeSpec {
                kind: ShapeKind::Line,
                stroke: None,
                fill: Some(RED.into()),
                ..good.clone()
            },
            ShapeSpec {
                to: (10.0, 40.0),
                ..good.clone()
            },
            ShapeSpec {
                kind: ShapeKind::Line,
                to: (10.0, 10.0),
                ..good.clone()
            },
            ShapeSpec {
                to: (260.0, 40.0),
                ..good.clone()
            },
            ShapeSpec {
                from: (10.0, f32::NAN),
                ..good.clone()
            },
            ShapeSpec {
                line_width: 0.05,
                ..good.clone()
            },
            ShapeSpec {
                line_width: 51.0,
                ..good.clone()
            },
            ShapeSpec {
                dash: LineDash::Custom,
                ..good.clone()
            },
            ShapeSpec {
                opacity: 1.5,
                ..good.clone()
            },
            ShapeSpec {
                radius: -1.0,
                ..good.clone()
            },
        ];
        for shape in bad {
            let error = session.insert_shape(0, &shape).unwrap_err();
            assert!(
                matches!(error, EditError::Argument(_)),
                "{shape:?}: {error}"
            );
        }
        assert_eq!(session.version(), 0);
        assert!(session.objects(0).unwrap().is_empty());
        // 浮点误差超出页面一点点的贴着页边
        let edge = ShapeSpec {
            to: (200.3, 300.2),
            ..good
        };
        let (id, _) = session.insert_shape(0, &edge).unwrap();
        let bounds = summary(session, id).bounds.unwrap();
        assert!(bounds.right < 202.0 && bounds.bottom > -2.0, "{bounds:?}");
    });
}

#[test]
fn every_style_change_is_one_step_and_undone_exactly() {
    with_session(blank(), |_, session| {
        let mut rect = spec(ShapeKind::Rect, (20.0, 20.0), (120.0, 80.0));
        rect.fill = Some(RED.into());
        rect.line_width = 4.0;
        let (id, _) = session.insert_shape(0, &rect).unwrap();
        let one = [id];
        let solid = Some((4.0, LineDash::Solid));
        let wide = |dash| Some((8.0, dash));
        let mut states = vec![(style(session, id), geometry(session, id))];
        let mut step = |session: &mut Session<'_>, want: ObjectStyle| {
            assert_eq!(style(session, id), want);
            states.push((want, geometry(session, id)));
        };
        session
            .set_path_style(&one, PathStyle::Stroke(BLUE.into()))
            .unwrap();
        step(
            session,
            expected(rgba(RED, 255), rgba(BLUE, 255), solid, 1.0),
        );
        session.set_path_style(&one, PathStyle::NoFill).unwrap();
        step(session, expected(None, rgba(BLUE, 255), solid, 1.0));
        session.set_fill_rgb(&one, 20, 160, 40).unwrap();
        step(
            session,
            expected(rgba(GREEN, 255), rgba(BLUE, 255), solid, 1.0),
        );
        session.set_path_style(&one, PathStyle::NoStroke).unwrap();
        step(session, expected(rgba(GREEN, 255), None, None, 1.0));
        // 文件里写着线宽的接着用，实线
        session
            .set_path_style(&one, PathStyle::Stroke(BLACK.into()))
            .unwrap();
        step(
            session,
            expected(rgba(GREEN, 255), rgba(BLACK, 255), solid, 1.0),
        );
        session
            .set_path_style(&one, PathStyle::LineWidth(8.0))
            .unwrap();
        step(
            session,
            expected(
                rgba(GREEN, 255),
                rgba(BLACK, 255),
                wide(LineDash::Solid),
                1.0,
            ),
        );
        session
            .set_path_style(&one, PathStyle::Dash(LineDash::Dashed))
            .unwrap();
        step(
            session,
            expected(
                rgba(GREEN, 255),
                rgba(BLACK, 255),
                wide(LineDash::Dashed),
                1.0,
            ),
        );
        session.set_opacity(&one, 0.25).unwrap();
        step(
            session,
            expected(
                rgba(GREEN, 64),
                rgba(BLACK, 64),
                wide(LineDash::Dashed),
                0.25,
            ),
        );
        session
            .set_path_style(&one, PathStyle::Dash(LineDash::Dotted))
            .unwrap();
        step(
            session,
            expected(
                rgba(GREEN, 64),
                rgba(BLACK, 64),
                wide(LineDash::Dotted),
                0.25,
            ),
        );
        session
            .set_path_style(&one, PathStyle::Dash(LineDash::Solid))
            .unwrap();
        step(
            session,
            expected(
                rgba(GREEN, 64),
                rgba(BLACK, 64),
                wide(LineDash::Solid),
                0.25,
            ),
        );
        let labels: Vec<String> = session
            .history()
            .entries
            .into_iter()
            .skip(1)
            .map(|e| e.label)
            .collect();
        assert_eq!(
            labels,
            [
                "改 1 个对象的描边色",
                "改 1 个对象的填充色",
                "改 1 个对象的填充色",
                "改 1 个对象的描边色",
                "改 1 个对象的描边色",
                "改 1 个对象的线宽",
                "改 1 个对象的线型",
                "改 1 个对象的不透明度",
                "改 1 个对象的线型",
                "改 1 个对象的线型",
            ]
        );
        for (want, shape) in states.iter().rev().skip(1) {
            session.undo().unwrap();
            assert_eq!(&style(session, id), want);
            assert_eq!(&geometry(session, id), shape);
        }
        for (want, shape) in states.iter().skip(1) {
            session.redo().unwrap();
            assert_eq!(&style(session, id), want);
            assert_eq!(&geometry(session, id), shape);
        }
    });
}

#[test]
fn a_stroke_turned_on_is_one_point_wide_unless_the_file_says_otherwise() {
    // 三个只填充的方块：什么也没写、写着 3 w、放大过 2 倍
    let content = "1 0 0 rg 10 10 40 20 re f q 3 w 60 10 40 20 re f Q \
                   q 2 0 0 2 0 0 cm 55 20 20 10 re f Q";
    with_session(pdf("", "", &[], content), |lib, session| {
        let all = ids(session);
        session
            .set_path_style(&all, PathStyle::Stroke(BLUE.into()))
            .unwrap();
        let widths: Vec<f32> = all
            .iter()
            .map(|&id| style(session, id).line_width.unwrap())
            .collect();
        assert_eq!(widths, [1.0, 3.0, 1.0]);
        assert!(
            all.iter()
                .all(|&id| style(session, id).dash == Some(LineDash::Solid))
        );
        assert!(near(geometry(session, all[2]).4, 0.5), "放大过的存 0.5");
        assert_eq!(live(session), reopened(lib, session));
    });
}

#[test]
fn line_width_is_what_is_seen_on_scaled_paths() {
    let content = "q 2 0 0 4 0 0 cm 1 w 10 10 m 50 10 l S Q q 2 0 0 4 0 0 cm 1 w 10 20 m 10 40 l S Q \
                   q 2 0 0 4 0 0 cm 1 w 30 30 10 5 re S Q";
    with_session(pdf("", "", &[], content), |_, session| {
        let all = ids(session);
        let widths = |session: &mut Session<'_>| -> Vec<f32> {
            all.iter()
                .map(|&id| style(session, id).line_width.unwrap())
                .collect()
        };
        assert_eq!(widths(session), [4.0, 2.0, 2.83]);
        session
            .set_path_style(&all, PathStyle::LineWidth(2.0))
            .unwrap();
        assert_eq!(widths(session), [2.0, 2.0, 2.0]);
        let stored: Vec<f32> = all.iter().map(|&id| geometry(session, id).4).collect();
        assert!(near(stored[0], 0.5) && near(stored[1], 1.0) && near(stored[2], 2.0 / 8f32.sqrt()));
        session.undo().unwrap();
        assert_eq!(widths(session), [4.0, 2.0, 2.83]);
    });
}

#[test]
fn dashes_follow_the_line_width_and_other_patterns_are_kept() {
    with_session(
        pdf("", "", &[], "[7 3] 0 d 2 w 10 10 m 100 10 l S"),
        |_, session| {
            let one = ids(session);
            let id = one[0];
            let dash = |session: &mut Session<'_>| {
                let (_, _, (pattern, _), cap, _) = geometry(session, id);
                (style(session, id).dash.unwrap(), pattern, cap.unwrap())
            };
            let set = |session: &mut Session<'_>, style| {
                session.set_path_style(&one, style).unwrap();
                dash(session)
            };
            assert_eq!(
                dash(session),
                (LineDash::Custom, vec![7.0, 3.0], LineCap::Butt)
            );
            assert_eq!(
                set(session, PathStyle::LineWidth(5.0)),
                (LineDash::Custom, vec![7.0, 3.0], LineCap::Butt)
            );
            assert_eq!(
                set(session, PathStyle::Dash(LineDash::Dashed)),
                (LineDash::Dashed, vec![20.0, 10.0], LineCap::Butt)
            );
            assert_eq!(
                set(session, PathStyle::LineWidth(2.0)),
                (LineDash::Dashed, vec![8.0, 4.0], LineCap::Butt)
            );
            assert_eq!(
                set(session, PathStyle::Dash(LineDash::Dotted)),
                (LineDash::Dotted, vec![0.0, 4.0], LineCap::Round)
            );
            assert_eq!(
                set(session, PathStyle::LineWidth(3.0)),
                (LineDash::Dotted, vec![0.0, 6.0], LineCap::Round)
            );
            assert_eq!(
                set(session, PathStyle::Dash(LineDash::Solid)),
                (LineDash::Solid, vec![], LineCap::Butt)
            );
        },
    );
}

/// 圆点画得出来：点线上隔一段有墨、有空。
#[test]
fn a_dotted_line_is_drawn_as_round_dots() {
    with_session(blank(), |lib, session| {
        let mut line = spec(ShapeKind::Line, (10.0, 50.0), (190.0, 50.0));
        (line.line_width, line.dash) = (6.0, LineDash::Dotted);
        session.insert_shape(0, &line).unwrap();
        for bitmap in [live(session), reopened(lib, session)] {
            // 圆点在 10、22、34……处，直径 6
            for k in 0..15 {
                let x = 10 + 12 * k;
                assert!(pixel(&bitmap, x, 49)[0] < 100, "圆点 {x}");
                assert_eq!(pixel(&bitmap, x + 6, 49), [255; 3], "空 {x}");
            }
        }
    });
}

/// 沿一条线数黑的像素：从 `from` 起往 `step` 方向走 `count` 个。
fn dark_run(bitmap: &Bitmap, from: (u32, u32), step: (u32, u32), count: u32) -> u32 {
    (0..count)
        .filter(|i| pixel(bitmap, from.0 + step.0 * i, from.1 + step.1 * i)[0] < 128)
        .count() as u32
}

/// 以用户空间里的 `(x, y)` 为不动点缩放。
fn scale_about(sx: f32, sy: f32, (x, y): (f32, f32)) -> Matrix {
    Matrix {
        a: sx,
        d: sy,
        e: x - sx * x,
        f: y - sy * y,
        ..Matrix::IDENTITY
    }
}

#[test]
fn scaling_a_drawn_rect_keeps_all_four_edges_the_same() {
    with_session(blank(), |lib, session| {
        // 显示 (20, 40)–(60, 80)：用户空间 x 20–60、y 220–260
        let mut rect = spec(ShapeKind::Rect, (20.0, 40.0), (60.0, 80.0));
        rect.line_width = 10.0;
        let (id, _) = session.insert_shape(0, &rect).unwrap();
        let before = geometry(session, id);
        session
            .transform(&[id], scale_about(3.0, 1.0, (20.0, 220.0)))
            .unwrap();
        let (matrix, segments, _, _, width) = geometry(session, id);
        assert_eq!(matrix, Matrix::IDENTITY);
        assert!(near(width, 10.0));
        let right = segments.iter().map(|s| s.x).fold(f32::MIN, f32::max);
        assert!(near(right, 140.0), "{segments:?}");
        for bitmap in [live(session), reopened(lib, session)] {
            // 左边竖线、上边横线都是 10 pt
            assert_eq!(dark_run(&bitmap, (8, 60), (1, 0), 24), 10);
            assert_eq!(dark_run(&bitmap, (80, 28), (0, 1), 24), 10);
        }
        session.undo().unwrap();
        assert_eq!(geometry(session, id), before);
        session.redo().unwrap();
        assert!(near(geometry(session, id).1[2].x, 140.0));
    });
}

#[test]
fn scaling_a_drawn_line_keeps_width_and_dots_and_still_works_after_turning() {
    with_session(blank(), |lib, session| {
        let mut line = spec(ShapeKind::Line, (20.0, 100.0), (60.0, 100.0));
        (line.line_width, line.dash) = (4.0, LineDash::Dotted);
        let (id, _) = session.insert_shape(0, &line).unwrap();
        let look = |session: &mut Session<'_>| {
            let style = style(session, id);
            let (matrix, _, (pattern, _), cap, width) = geometry(session, id);
            (style.line_width, style.dash, matrix, pattern, cap, width)
        };
        let dots = (
            Some(4.0),
            Some(LineDash::Dotted),
            Matrix::IDENTITY,
            vec![0.0, 8.0],
            Some(LineCap::Round),
            4.0,
        );
        session
            .transform(&[id], scale_about(1.5, 1.5, (20.0, 200.0)))
            .unwrap();
        assert_eq!(look(session), dots);
        assert!(near(geometry(session, id).1[1].x, 80.0));
        // 转 30°：乘矩阵，不重新生成
        let (sin, cos) = 30f32.to_radians().sin_cos();
        let turn = Matrix {
            a: cos,
            b: sin,
            c: -sin,
            d: cos,
            e: 150.0,
            f: -30.0,
        };
        session.transform(&[id], turn).unwrap();
        assert!(geometry(session, id).0 != Matrix::IDENTITY);
        assert_eq!(style(session, id).line_width, Some(4.0));
        // 转过之后再拉：点换到用户空间，矩阵回到单位阵，线宽不变
        session
            .transform(&[id], scale_about(2.0, 0.5, (60.0, 160.0)))
            .unwrap();
        let after = look(session);
        assert_eq!(after.0, Some(4.0));
        assert_eq!(after.1, Some(LineDash::Dotted));
        assert_eq!(after.2, Matrix::IDENTITY);
        assert!(near(after.5, 4.0), "{}", after.5);
        session.undo().unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        assert!(near(geometry(session, id).1[1].x, 60.0));
        session.redo().unwrap();
        session.redo().unwrap();
        session.redo().unwrap();
        assert_eq!(look(session), after);
        // 存盘重开还认得，再拉照样
        let saved = session.save_full().unwrap().bytes;
        let doc = Document::load_shared(lib, saved, None).unwrap();
        let mut again = Session::from_document(lib, doc);
        let id = again.objects(0).unwrap()[0].id;
        again
            .transform(&[id], scale_about(2.0, 2.0, (60.0, 160.0)))
            .unwrap();
        let style = again.style(id).unwrap();
        assert_eq!(style.line_width, Some(4.0));
        assert_eq!(style.dash, Some(LineDash::Dotted));
    });
}

/// 文件里原有的路径、套了剪切的图形照旧乘矩阵；别的软件改成 CMYK 的图形照样重新生成，颜色不变。
#[test]
fn other_paths_are_scaled_by_their_matrix() {
    let content = "2 w 10 10 40 20 re S \
                   /MagShape <</shape (rect)>> BDC 0 0 0 1 k 10 60 40 20 re f EMC \
                   q 0 100 m 200 100 l 100 290 l 0 100 l h W n \
                   /MagShape <</shape (rect)>> BDC 1 0 0 RG 80 120 40 20 re S EMC Q";
    with_session(pdf("", "", &[], content), |_, session| {
        let all = ids(session);
        session
            .transform(&all, scale_about(2.0, 1.0, (0.0, 0.0)))
            .unwrap();
        for i in [0, 2] {
            let matrix = geometry(session, all[i]).0;
            assert!(near(matrix.a, 2.0) && near(matrix.d, 1.0), "{matrix:?}");
        }
        let matrix = geometry(session, all[1]).0;
        assert!(near(matrix.a, 1.0) && near(matrix.d, 1.0), "{matrix:?}");
        let bounds = summary(session, all[1]).bounds.unwrap();
        assert!(
            (bounds.left - 20.0).abs() < 0.01 && (bounds.right - 100.0).abs() < 0.01,
            "{bounds:?}"
        );
        let map = saved_map(session);
        assert_eq!(map.objects[1].fill_space, "DeviceCMYK");
        assert_eq!(map.objects[1].fill_color.components, [0.0, 0.0, 0.0, 1.0]);
    });
}

/// 换页面资源：CMYK、专色、图案、软蒙版、叠印、自定义虚线、非矩形剪切的路径。
fn prepress() -> Vec<u8> {
    let resources = "/ExtGState << /GSO 4 0 R /GSM 5 0 R >> \
                     /ColorSpace << /CS0 [/Separation /PANTONE#20123 /DeviceCMYK 7 0 R] >> \
                     /Pattern << /P0 8 0 R >>";
    let objects = [
        b"<< /Type /ExtGState /OP true /op true /OPM 1 >>".to_vec(),
        b"<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 6 0 R >> >>".to_vec(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 300] /Resources << >> \
             /Group << /Type /Group /S /Transparency /CS /DeviceGray >>",
            b"0.5 g 0 0 200 300 re f",
        ),
        b"<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.5 1 0] /N 1 >>".to_vec(),
        stream(
            "/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 4 4] \
             /XStep 4 /YStep 4 /Resources << >>",
            b"0 0 1 rg 0 0 2 2 re f",
        ),
    ];
    let content = "q /GSO gs 0 0 0 1 k 1 0 0 RG 2 w [5 3] 0 d 20 220 60 40 re B Q \
                   q /CS0 cs 0.6 scn 1 0 0 RG 100 220 60 40 re B Q \
                   q /Pattern cs /P0 scn 0 G 20 150 60 40 re B Q \
                   q /GSM gs 1 0 0 rg 0 0 1 RG 100 150 60 40 re B Q \
                   q 20 60 m 80 130 l 150 60 l 20 60 l h W n 0.2 g 0 0 1 RG 20 60 130 70 re B Q";
    pdf("", resources, &objects, content)
}

#[test]
fn changing_the_stroke_keeps_everything_else() {
    let original = map_of(&prepress());
    let fills: Vec<&str> = original
        .objects
        .iter()
        .map(|o| o.fill_space.as_str())
        .collect();
    assert_eq!(fills[0], "DeviceCMYK");
    assert_eq!(fills[3], "DeviceRGB");
    assert!(original.objects[0].params.overprint_fill);
    assert_ne!(original.objects[3].params.smask, "None");
    with_session(prepress(), |lib, session| {
        assert_eq!(session.check_fidelity(0).unwrap(), None);
        let all = ids(session);
        assert_eq!(all.len(), 5);
        let before = live(session);
        session
            .set_path_style(&all, PathStyle::Stroke(GREEN.into()))
            .unwrap();
        session
            .set_path_style(&all, PathStyle::LineWidth(5.0))
            .unwrap();
        // 填充的颜色值也照旧：各个框里面的像素不变
        let now = live(session);
        for (x, y) in [(50, 60), (130, 60), (50, 130), (130, 130), (80, 210)] {
            assert_eq!(pixel(&now, x, y), pixel(&before, x, y), "({x}, {y})");
        }
        let after = saved_map(session);
        for (z, (a, b)) in original.objects.iter().zip(&after.objects).enumerate() {
            assert_eq!(a.fill_space, b.fill_space, "{z}");
            assert_eq!(b.stroke_space, "DeviceRGB", "{z}");
            assert_eq!(b.params.line_width, 5.0, "{z}");
            assert_eq!(a.params.dash, b.params.dash, "{z}");
            assert_eq!(a.params.smask, b.params.smask, "{z}");
            assert_eq!(a.params.overprint_fill, b.params.overprint_fill, "{z}");
            assert_eq!(a.params.overprint_stroke, b.params.overprint_stroke, "{z}");
            assert_eq!(a.params.overprint_mode, b.params.overprint_mode, "{z}");
        }
        let diff = compare_pages(&original, &after).unwrap();
        // 线宽各算一处；只有原来是灰色描边的那个换了颜色空间
        assert_eq!((diff.gs, diff.color, diff.clip), (5, 1, 0), "{diff:?}");
        assert_eq!(live(session), reopened(lib, session));
        session.undo().unwrap();
        session.undo().unwrap();
        assert!(
            compare_pages(&original, &saved_map(session))
                .unwrap()
                .is_empty()
        );
    });
}

#[test]
fn filling_a_cmyk_path_is_undone_in_its_own_colour_space() {
    with_session(prepress(), |_, session| {
        let all = ids(session);
        session.set_fill_rgb(&all[..1], 10, 20, 30).unwrap();
        assert_eq!(saved_map(session).objects[0].fill_space, "DeviceRGB");
        session
            .set_path_style(&all[..1], PathStyle::NoStroke)
            .unwrap();
        session.undo().unwrap();
        session.undo().unwrap();
        assert!(
            compare_pages(&map_of(&prepress()), &saved_map(session))
                .unwrap()
                .is_empty()
        );
    });
}

/// 存盘之后各个对象画出来的填充色、描边色，颜色空间的定义按内容认。
fn colour_keys(bytes: &[u8]) -> Vec<(String, String)> {
    let pdf = PdfDocument::load(bytes.to_vec()).unwrap();
    map_of(bytes)
        .objects
        .iter()
        .map(|object| {
            let (fill, stroke) = object.painted_colors();
            let key = |color: Option<&_>| format!("{:?}", color.map(|c| key_of(&pdf, c)));
            (key(fill), key(stroke))
        })
        .collect()
}

#[test]
fn opacity_keeps_cmyk_spot_and_grey_colours_and_refuses_patterns() {
    let original = colour_keys(&prepress());
    with_session(prepress(), |_, session| {
        let all = ids(session);
        // 图案写不回去：单改、一起改都整条拒绝
        for targets in [&all[2..3], &all[..]] {
            let error = session.set_opacity(targets, 0.5).unwrap_err();
            assert!(matches!(error, EditError::Argument(_)), "{error}");
        }
        assert_eq!(session.version(), 0);
        // CMYK、专色、RGB、灰色一起改；填充、描边一起
        let others = [all[0], all[1], all[3], all[4]];
        session.set_opacity(&others, 0.5).unwrap();
        assert_eq!(session.history().entries.len(), 1);
        let bytes = session.save_full().unwrap().bytes;
        assert_eq!(colour_keys(&bytes), original, "颜色和颜色空间都不变");
        let after = map_of(&bytes);
        for i in [0, 1, 3, 4] {
            let params = &after.objects[i].params;
            assert!((params.fill_alpha - 0.5).abs() < 0.01, "{i}: {params:?}");
            assert!((params.stroke_alpha - 0.5).abs() < 0.01, "{i}: {params:?}");
            assert_eq!(style(session, all[i]).opacity, Some(0.5));
        }
        assert!(after.objects[0].params.overprint_fill, "叠印还在");
        assert_ne!(after.objects[3].params.smask, "None", "软蒙版还在");
        session.undo().unwrap();
        assert_eq!(colour_keys(&session.save_full().unwrap().bytes), original);
        assert_eq!(style(session, all[0]).opacity, Some(1.0));
    });
}

fn barcode() -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Code128,
        content: "MAG0001".to_owned(),
        size: 20.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

#[test]
fn path_styles_are_only_for_paths_and_never_leave_nothing_to_see() {
    let resources = "/Font << /F1 4 0 R >>";
    let font = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec();
    let content =
        "1 0 0 rg 10 10 40 20 re f 0 0 1 RG 60 10 40 20 re S BT /F1 12 Tf 10 100 Td (Hi) Tj ET";
    with_session(pdf("", resources, &[font], content), |_, session| {
        let (barcode_id, _) = session
            .place_component(0, &barcode(), (20.0, 200.0))
            .unwrap();
        let all = ids(session);
        let (filled, stroked, text) = (all[0], all[1], all[2]);
        let version = session.version();
        for (targets, style) in [
            (vec![text], PathStyle::Stroke(BLUE.into())),
            (vec![barcode_id], PathStyle::LineWidth(2.0)),
            (vec![filled], PathStyle::NoFill),
            (vec![stroked], PathStyle::NoStroke),
            (vec![filled, text], PathStyle::Stroke(BLUE.into())),
            (vec![filled], PathStyle::LineWidth(0.05)),
            (vec![filled], PathStyle::LineWidth(60.0)),
            (vec![filled], PathStyle::Dash(LineDash::Custom)),
        ] {
            let error = session.set_path_style(&targets, style.clone()).unwrap_err();
            assert!(
                matches!(error, EditError::Argument(_)),
                "{style:?}: {error}"
            );
        }
        assert!(session.set_opacity(&[filled], 1.5).is_err());
        // 组件、文字照图片印章的规矩拒绝
        for id in [barcode_id, text] {
            let error = session.set_opacity(&[id], 0.5).unwrap_err();
            assert!(matches!(error, EditError::Component(_)), "{error}");
        }
        assert_eq!(session.version(), version);
        // 文字的填充色照旧能改
        session.set_fill_rgb(&[text, stroked], 20, 160, 40).unwrap();
        assert_eq!(style(session, text).fill, rgba(GREEN, 255));
        assert_eq!(style(session, stroked).fill, rgba(GREEN, 255));
        assert_eq!(style(session, stroked).stroke, rgba([0, 0, 255], 255));
        // 组件的填充色照旧，不改画法；组件画成的路径不给线宽、不透明度
        session.set_fill_rgb(&[barcode_id], 0, 0, 0).unwrap();
        let barcode = style(session, barcode_id);
        assert_eq!(barcode.stroke, None);
        assert_eq!(barcode.opacity, None);
    });
}

#[test]
fn a_thicker_line_repaints_the_whole_line_and_leaves_no_trail() {
    with_session(blank(), |lib, session| {
        let (id, _) = session
            .insert_shape(0, &spec(ShapeKind::Line, (20.0, 100.0), (180.0, 100.0)))
            .unwrap();
        let covers = |area: Rect, half: f32| {
            area.bottom <= 200.0 - half && area.top >= 200.0 + half && area.left <= 20.0
        };
        let change = session
            .set_path_style(&[id], PathStyle::LineWidth(30.0))
            .unwrap();
        assert!(covers(change.pages[0].area.unwrap(), 15.0));
        assert_eq!(live(session), reopened(lib, session));
        let change = session
            .set_path_style(&[id], PathStyle::LineWidth(1.0))
            .unwrap();
        assert!(
            covers(change.pages[0].area.unwrap(), 15.0),
            "原来那么宽的也要重画"
        );
        assert_eq!(live(session), reopened(lib, session));
    });
}

#[test]
fn shapes_work_on_overlay_only_pages() {
    // 两页共用一条内容流：保真校验不过
    let page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>".to_vec();
    let body = b"0 0 1 rg 10 10 50 50 re f";
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page.clone(),
        page,
        stream("", body),
    ];
    with_session(build_pdf(&objects), |_, session| {
        let original = ids(session)[0];
        let mut rect = spec(ShapeKind::Rect, (80.0, 20.0), (120.0, 60.0));
        rect.fill = Some(RED.into());
        let (first, _) = session.insert_shape(0, &rect).unwrap();
        let (second, _) = session
            .insert_shape(0, &spec(ShapeKind::Line, (10.0, 150.0), (90.0, 150.0)))
            .unwrap();
        assert!(session.check_fidelity(0).unwrap().is_some());
        session
            .set_path_style(&[first], PathStyle::Stroke(BLUE.into()))
            .unwrap();
        session
            .transform(&[first], scale_about(2.0, 1.0, (80.0, 160.0)))
            .unwrap();
        assert_eq!(geometry(session, first).0, Matrix::IDENTITY, "重新生成的");
        session
            .set_path_style(&[second], PathStyle::Dash(LineDash::Dashed))
            .unwrap();
        session
            .transform(&[second], scale_about(2.0, 1.0, (10.0, 50.0)))
            .unwrap();
        assert!(matches!(
            session.set_path_style(&[original], PathStyle::Stroke(BLUE.into())),
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
        for _ in 0..4 {
            session.undo().unwrap();
        }
        for _ in 0..4 {
            session.redo().unwrap();
        }
        assert_eq!(style(session, first).stroke, rgba(BLUE, 255));
        let saved = session
            .document()
            .save_to_vec(SaveFlags::NO_INCREMENTAL)
            .unwrap();
        let parsed = PdfDocument::load(saved).unwrap();
        let Some(PdfObject::Stream(shared)) = parsed.object(5) else {
            panic!("共用的内容流还是 5 号对象");
        };
        assert_eq!(parsed.decode_stream(&shared), body, "共用的内容流原样留着");
    });
}

#[test]
fn the_fill_rule_of_a_path_is_kept() {
    with_session(
        pdf("", "", &[], "1 0 0 rg 10 10 40 40 re 20 20 20 20 re f*"),
        |_, session| {
            let one = ids(session);
            session
                .set_path_style(&one, PathStyle::Stroke(BLUE.into()))
                .unwrap();
            session.set_fill_rgb(&one, 0, 0, 0).unwrap();
            let (page, z) = session.locate(one[0]).unwrap();
            let page_obj = session.doc.keep_page(page).unwrap();
            let object = page_obj.object(z).unwrap();
            assert_eq!(object.path_modes(), Some((FillMode::EvenOdd, true)));
        },
    );
}

/// 缩放时换上去的新路径留在原来那条内容流里、层级不变；撤销换回原来的，画面和原样一致。
#[test]
fn a_rebuilt_shape_stays_in_its_content_stream() {
    let first = b"/MagShape <</shape (rect)>> BDC 1 0 0 RG 4 w 20 20 40 20 re S EMC";
    let second = b"0 0 1 rg 100 100 20 20 re f \
                   /MagShape <</shape (ellipse)>> BDC 0 0 0 RG 2 w 60 200 m 60 220 90 220 90 200 c S EMC";
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents [4 0 R 5 0 R] >>".to_vec(),
        stream("", first),
        stream("", second),
    ];
    with_session(build_pdf(&objects), |lib, session| {
        let original = live(session);
        let all = ids(session);
        let shapes = [all[0], all[2]];
        let kinds = |session: &mut Session<'_>| -> Vec<(ObjectId, ObjectKind)> {
            session
                .objects(0)
                .unwrap()
                .iter()
                .map(|o| (o.id, o.kind))
                .collect()
        };
        let order = kinds(session);
        session
            .transform(&shapes, scale_about(1.5, 2.0, (0.0, 0.0)))
            .unwrap();
        assert_eq!(kinds(session), order, "编号、层级不变");
        assert!(
            shapes
                .iter()
                .all(|&id| geometry(session, id).0 == Matrix::IDENTITY)
        );
        let scaled = live(session);
        assert_eq!(scaled, reopened(lib, session));
        assert_eq!(saved_map(session).objects.len(), 3);
        session.undo().unwrap();
        assert_eq!(live(session), original);
        assert_eq!(reopened(lib, session), original);
        session.redo().unwrap();
        assert_eq!(live(session), scaled);
    });
}

/// 页面资源里直接写着图形状态字典（cairo 等导出的文件里常见）时，换上副本、撤销、重做、再改都没事。
#[test]
fn restyling_keeps_inline_graphics_states_alive() {
    let resources = "/ExtGState << /G0 << /ca 0.5 /CA 0.5 /BM /Multiply >> >>";
    let content =
        "q /G0 gs 1 0 0 RG 1 0 0 rg 10 10 50 50 re B Q q /G0 gs 0 0 1 rg 80 10 50 50 re f Q";
    with_session(pdf("", resources, &[], content), |lib, session| {
        let original = map_of(&pdf("", resources, &[], content));
        let all = ids(session);
        session
            .set_path_style(&all[..1], PathStyle::LineWidth(4.0))
            .unwrap();
        session.set_opacity(&all, 1.0).unwrap();
        session.set_fill_rgb(&all, 0, 0, 0).unwrap();
        let changed = live(session);
        assert_eq!(changed, reopened(lib, session));
        for _ in 0..3 {
            session.undo().unwrap();
        }
        assert!(
            compare_pages(&original, &saved_map(session))
                .unwrap()
                .is_empty()
        );
        for _ in 0..3 {
            session.redo().unwrap();
        }
        assert_eq!(live(session), changed);
        session.delete(&all).unwrap();
        session.undo().unwrap();
        assert_eq!(reopened(lib, session), changed);
    });
}
