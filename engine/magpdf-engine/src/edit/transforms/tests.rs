//! `edit.transform`、`edit.transformEach`：几页一起、要么全做要么全不做、撤销重做逐位还原、单位矩阵、重复编号、
//! 历史记录里的叫法、哪些对象能怎么变（条码翻转、斜切拒绝，文字类组件改参数留得住）、剪切和画的图形照各自的
//! 矩阵走、一千项的用时。

use std::time::Instant;

use magpdf_content::PdfDocument;
use magpdf_content::content::Content;
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::{LineDash, ShapeKind, TransformLabel};
use pdfium_sys::{Bitmap, Document, Library, Matrix, Rect, RenderOptions};

use crate::component::{ComponentKind, ComponentSpec, OwnedValue, Placement, turn_about};
use crate::edit::tests::FAIL_SETTLE;
use crate::edit::{EditError, ObjectId, ObjectSummary, Paint, Session, ShapeSpec};

const FLIP_REFUSED: &str = "条码翻转以后扫不出来，不能翻转";
const SKEW_REFUSED: &str = "条码斜切以后扫不出来，不能斜切";

// ---- 样本 ----

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 按先后编号（从 1 起）拼成一份文件，第一个是目录。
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

/// 一份文件：每页一条内容流，页面 200×200，资源里有字体 F1、图片 Im1、内容组 Fm0、渐变 Sh1、里面画着渐变的内容组
/// Fm1。
pub(in crate::edit) fn document(pages: &[&str]) -> Vec<u8> {
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        String::new(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB \
             /BitsPerComponent 8 /Filter /ASCIIHexDecode",
            "ff000000ff000000ffffff00>",
        ),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 40 40]",
            "0 0.6 0 rg 0 0 18 40 re f 0 0 1 rg 22 0 18 40 re f",
        ),
        "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [20 0 80 0] /Function << /FunctionType 2 \
         /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 200] \
             /Resources << /Shading << /Sh1 6 0 R >> >>",
            "/Sh1 sh",
        ),
    ];
    let resources = "<< /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R /Fm0 5 0 R /Fm1 7 0 R >> \
                     /Shading << /Sh1 6 0 R >> >>";
    let mut kids = Vec::new();
    for data in pages {
        let page = objects.len() + 1;
        kids.push(format!("{page} 0 R"));
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources {resources} \
             /Contents {} 0 R >>",
            page + 1
        ));
        objects.push(stream("", data));
    }
    objects[1] = format!(
        "<< /Type /Pages /Kids [{}] /Count {} >>",
        kids.join(" "),
        kids.len()
    );
    assemble(&objects)
}

/// 两页共用一条内容流：只能添加内容。
fn shared_stream() -> Vec<u8> {
    let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>".to_owned();
    assemble(&[
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_owned(),
        page.clone(),
        page,
        stream("", "q 1 0 0 rg 10 150 30 30 re f Q"),
    ])
}

/// 一页：红方块、一行字。
const PAGE: &str = "q 1 0 0 rg 20 150 30 20 re f Q BT /F1 14 Tf 0 0 0 rg 60 155 Td (Text) Tj ET";

/// 各种对象：斜放着的描边方块、文字、图片、内容组、套着剪切的方块。
const MIXED: &str = "q 0.8 0.6 -0.6 0.8 60 20 cm 2 w 0 0 1 RG 0 0 30 20 re S Q \
     BT /F1 14 Tf 0 0 0 rg 20 170 Td (Mixed text) Tj ET \
     q 30 0 0 30 120 150 cm /Im1 Do Q \
     q 1 0 0 1 20 80 cm /Fm0 Do Q \
     q 100 80 40 40 re W n 0 0.5 0 rg 90 70 60 60 re f Q";

// ---- 小工具 ----

pub(in crate::edit) fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

pub(in crate::edit) fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn objects(session: &mut Session<'_>, page: usize) -> Vec<ObjectSummary> {
    session.objects(page).unwrap()
}

pub(in crate::edit) fn ids(session: &mut Session<'_>, page: usize) -> Vec<ObjectId> {
    objects(session, page).iter().map(|o| o.id).collect()
}

fn bounds(session: &mut Session<'_>, page: usize, id: ObjectId) -> Rect {
    objects(session, page)
        .into_iter()
        .find(|o| o.id == id)
        .unwrap()
        .bounds
        .unwrap()
}

fn center(session: &mut Session<'_>, page: usize, id: ObjectId) -> (f32, f32) {
    let b = bounds(session, page, id);
    ((b.left + b.right) / 2.0, (b.bottom + b.top) / 2.0)
}

/// 一直开着的那份页面上各个对象的矩阵和包围盒（比写进内容流的多几位有效数字）。
pub(in crate::edit) fn live(
    session: &Session<'_>,
    page: usize,
) -> Vec<(Option<Matrix>, Option<Rect>)> {
    let page = session.doc.keep_page(page).unwrap();
    page.objects()
        .map(|object| (object.matrix(), object.bounds()))
        .collect()
}

pub(in crate::edit) fn shown(session: &Session<'_>, page: usize) -> Bitmap {
    let page = session.document().load_page(page).unwrap();
    page.render(RenderOptions::dpi(144.0)).unwrap()
}

/// 存出来的文件里这一页的内容流。PDFium 每次重新生成内容流，图片、内容组的资源名编号都往后排（`/FXX1`、
/// `/FXX5`），比较时去掉编号。
pub(in crate::edit) fn content(session: &Session<'_>, page: usize) -> String {
    let saved = session.save_full().unwrap();
    let pdf = PdfDocument::load_shared(saved.bytes).unwrap();
    let info = walk_pages(&pdf).swap_remove(page).unwrap();
    let content = Content::read(&pdf, &info.contents);
    let mut text = String::from_utf8_lossy(&content.data).into_owned();
    let mut from = 0;
    while let Some(found) = text[from..].find("/FXX") {
        let digits = from + found + "/FXX".len();
        let end = digits
            + text[digits..]
                .bytes()
                .take_while(u8::is_ascii_digit)
                .count();
        text.replace_range(digits..end, "");
        from = digits;
    }
    text
}

pub(in crate::edit) fn labels(session: &Session<'_>) -> Vec<String> {
    let history = session.history();
    history.entries[..history.applied]
        .iter()
        .map(|entry| entry.label.clone())
        .collect()
}

fn last_label(session: &Session<'_>) -> String {
    labels(session).pop().unwrap()
}

#[track_caller]
pub(in crate::edit) fn refusal<T: std::fmt::Debug>(result: Result<T, EditError>) -> String {
    match result {
        Err(EditError::Argument(message)) => message,
        other => panic!("{other:?}"),
    }
}

pub(in crate::edit) fn shift(dx: f32, dy: f32) -> Matrix {
    Matrix::translation(dx, dy)
}

fn linear(a: f32, b: f32, c: f32, d: f32) -> Matrix {
    Matrix {
        a,
        b,
        c,
        d,
        e: 0.0,
        f: 0.0,
    }
}

pub(in crate::edit) fn rotate(degrees: f32, at: (f32, f32)) -> Matrix {
    let (sin, cos) = degrees.to_radians().sin_cos();
    turn_about(linear(cos, sin, -sin, cos), at)
}

fn scale(sx: f32, sy: f32, at: (f32, f32)) -> Matrix {
    turn_about(Matrix::scale(sx, sy), at)
}

fn skew(k: f32, at: (f32, f32)) -> Matrix {
    turn_about(linear(1.0, 0.0, k, 1.0), at)
}

fn component(kind: ComponentKind) -> ComponentSpec {
    ComponentSpec {
        kind,
        content: kind.default_content(),
        size: kind.default_size(),
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

fn rectangle(x: f32, y: f32) -> ShapeSpec {
    ShapeSpec {
        kind: ShapeKind::Rect,
        from: (x, y),
        to: (x + 30.0, y + 20.0),
        radius: 0.0,
        fill: Some(Paint::Rgb([200, 120, 0])),
        stroke: Some(Paint::Rgb([0, 0, 0])),
        line_width: 2.0,
        dash: LineDash::Solid,
        opacity: 1.0,
    }
}

// ---- 几页一起、撤销重做 ----

#[test]
fn several_pages_move_in_one_step() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE, PAGE, PAGE]));
        let pages: Vec<Vec<ObjectId>> = (0..3).map(|page| ids(&mut session, page)).collect();
        let all =
            |session: &Session<'_>| -> Vec<_> { (0..3).map(|page| live(session, page)).collect() };
        let before = all(&session);
        let version = session.version();

        let items = vec![
            (pages[0].clone(), shift(10.0, -20.0)),
            (vec![pages[1][0]], shift(0.0, -40.0)),
            (
                vec![pages[2][1]],
                rotate(90.0, center(&mut session, 2, pages[2][1])),
            ),
        ];
        let change = session
            .transform_each(&items, TransformLabel::Transform)
            .unwrap();
        assert_eq!(change.version, version + 1, "一步");
        assert_eq!(labels(&session), ["变换 4 个对象"]);
        let changed: Vec<(usize, Vec<ObjectId>)> = change
            .pages
            .iter()
            .map(|page| (page.page, page.modified.clone()))
            .collect();
        assert_eq!(
            changed,
            [
                (0, pages[0].clone()),
                (1, vec![pages[1][0]]),
                (2, vec![pages[2][1]])
            ]
        );
        let moved = bounds(&mut session, 0, pages[0][0]);
        assert_eq!(
            [moved.left, moved.bottom, moved.right, moved.top],
            [30.0, 130.0, 60.0, 150.0]
        );
        assert_eq!(live(&session, 1)[1], before[1][1], "没在清单里的不动");

        let done = all(&session);
        let undone = session.undo().unwrap();
        assert_eq!(undone.pages.len(), 3);
        assert_eq!(all(&session), before, "撤销");
        session.redo().unwrap();
        assert_eq!(all(&session), done, "重做");
    });
}

#[test]
fn undo_and_redo_restore_every_bit() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[MIXED]));
        session.insert_shape(0, &rectangle(150.0, 20.0)).unwrap();
        let ids = ids(&mut session, 0);
        assert_eq!(ids.len(), 6);
        let (original, look) = (live(&session, 0), shown(&session, 0));

        let at: Vec<(f32, f32)> = ids.iter().map(|&id| center(&mut session, 0, id)).collect();
        let matrices = [
            rotate(33.0, at[0]),
            scale(1.7, 0.6, at[1]),
            scale(-1.0, 1.0, at[2]),
            skew(0.4, at[3]),
            shift(7.3, -3.1),
            scale(1.5, 2.0, at[5]),
        ];
        let items: Vec<_> = ids
            .iter()
            .zip(matrices)
            .map(|(&id, m)| (vec![id], m))
            .collect();
        session
            .transform_each(&items, TransformLabel::Transform)
            .unwrap();
        assert_eq!(last_label(&session), "变换 6 个对象");
        let (done, done_look) = (live(&session, 0), shown(&session, 0));
        assert_ne!(done_look.bgra(), look.bgra());
        let written = content(&session, 0);

        session.undo().unwrap();
        assert_eq!(live(&session, 0), original, "矩阵和包围盒逐位还原");
        assert_eq!(shown(&session, 0).bgra(), look.bgra(), "画面逐像素还原");
        let undone = content(&session, 0);

        session.redo().unwrap();
        assert_eq!(live(&session, 0), done);
        assert_eq!(shown(&session, 0).bgra(), done_look.bgra());
        assert_eq!(content(&session, 0), written, "重做和做完时写出的内容一样");
        session.undo().unwrap();
        assert_eq!(content(&session, 0), undone, "撤销和上次撤销写出的内容一样");
        assert_eq!(live(&session, 0), original);

        // 保存重开和撤销之前看到的一样
        let saved = session.save_full().unwrap();
        let again = open(lib, saved.bytes.to_vec());
        assert_eq!(shown(&again, 0).bgra(), look.bgra());
    });
}

/// 渐变的剪切跟着对象走一次，不走两次（PDFium 变换渐变时已经带上了剪切）。
#[test]
fn a_clipped_gradient_moves_with_its_clip() {
    with_lib(|lib| {
        let mut session = open(lib, document(&["q 20 20 60 60 re W n /Sh1 sh Q"]));
        let id = ids(&mut session, 0)[0];
        assert_eq!(
            bounds(&mut session, 0, id),
            Rect {
                left: 20.0,
                bottom: 20.0,
                right: 80.0,
                top: 80.0
            }
        );
        let look = shown(&session, 0);
        session
            .transform_each(&[(vec![id], shift(100.0, 0.0))], TransformLabel::Transform)
            .unwrap();
        let moved = bounds(&mut session, 0, id);
        assert_eq!(
            [moved.left, moved.bottom, moved.right, moved.top],
            [120.0, 20.0, 180.0, 80.0]
        );
        let page = session.doc.keep_page(0).unwrap();
        eprintln!("剪切：{:?}", page.object(0).unwrap().clip_paths());
        drop(page);
        let saved = open(lib, session.save_full().unwrap().bytes.to_vec());
        let now = shown(&session, 0);
        let again = shown(&saved, 0);
        for (x, y, what) in [
            (150, 50, "中间"),
            (110, 50, "左边外面"),
            (190, 50, "右边外面"),
        ] {
            eprintln!(
                "{what}：内存 {:?} 存盘 {:?}",
                pixel(&now, x, y),
                pixel(&again, x, y)
            );
        }
        session.undo().unwrap();
        assert_eq!(shown(&session, 0).bgra(), look.bgra());
    });
}

/// 页面高 200 pt、144 dpi 的画面上 `(x, y)`（PDF 用户空间）这一点的颜色（BGRA）。
pub(in crate::edit) fn pixel(bitmap: &Bitmap, x: u32, y: u32) -> [u8; 4] {
    bitmap.pixel(x * 2, bitmap.height() - y * 2)
}

// ---- 要么全做，要么全不做 ----

#[test]
fn one_bad_item_leaves_everything_alone() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE, PAGE]));
        let first = ids(&mut session, 0);
        let second = ids(&mut session, 1);
        session.transform(&second, shift(1.0, 0.0)).unwrap();
        session.undo().unwrap();
        session.set_meta(&[second[1]], None, Some(true)).unwrap();
        let state = |session: &Session<'_>| {
            (
                session.version(),
                labels(session),
                session.can_redo(),
                live(session, 0),
                live(session, 1),
            )
        };
        let before = state(&session);

        let items = |bad: (Vec<ObjectId>, Matrix)| vec![(first.clone(), shift(5.0, 0.0)), bad];
        let run = |session: &mut Session<'_>, bad| {
            session.transform_each(&items(bad), TransformLabel::Transform)
        };
        assert!(matches!(
            run(&mut session, (vec![ObjectId(9999)], shift(1.0, 0.0))),
            Err(EditError::NoObject(ObjectId(9999)))
        ));
        assert!(matches!(
            run(&mut session, (vec![second[1]], shift(1.0, 0.0))),
            Err(EditError::UserLocked)
        ));
        assert!(matches!(
            run(&mut session, (vec![second[0]], Matrix::scale(0.0, 1.0))),
            Err(EditError::SingularMatrix)
        ));
        assert_eq!(
            refusal(run(&mut session, (vec![second[0]], shift(f32::NAN, 0.0)))),
            "变换矩阵里有无穷大或者不是数的值"
        );
        assert_eq!(
            refusal(run(
                &mut session,
                (vec![second[0]], shift(0.0, f32::INFINITY))
            )),
            "变换矩阵里有无穷大或者不是数的值"
        );
        assert!(matches!(
            run(&mut session, (Vec::new(), shift(1.0, 0.0))),
            Err(EditError::NoTarget)
        ));
        assert_eq!(
            refusal(run(&mut session, (vec![first[0]], shift(1.0, 0.0)))),
            "同一个对象列了两次"
        );
        assert_eq!(
            refusal(session.transform_each(
                &[(vec![second[0], second[0]], shift(1.0, 0.0))],
                TransformLabel::Align,
            )),
            "同一个对象列了两次"
        );
        assert!(matches!(
            session.transform_each(&[], TransformLabel::Transform),
            Err(EditError::NoTarget)
        ));
        let crowd = vec![(vec![first[0]], Matrix::IDENTITY); 5001];
        assert_eq!(
            refusal(session.transform_each(&crowd, TransformLabel::Transform)),
            "一次最多变换 5000 项"
        );
        assert_eq!(state(&session), before, "一样也没改，撤销记录没动");

        // 写内容流失败：做了的全部撤回
        FAIL_SETTLE.set(true);
        session
            .transform_each(
                &[
                    (first.clone(), rotate(10.0, (30.0, 30.0))),
                    (vec![second[0]], shift(3.0, 3.0)),
                ],
                TransformLabel::Transform,
            )
            .unwrap_err();
        assert_eq!(state(&session), before);
    });
}

#[test]
fn a_page_that_only_takes_new_content_stops_the_whole_command() {
    with_lib(|lib| {
        let mut session = open(lib, shared_stream());
        let old = ids(&mut session, 0);
        let (added, _) = session.insert_shape(0, &rectangle(100.0, 20.0)).unwrap();
        let before = (session.version(), live(&session, 0), live(&session, 1));
        assert!(matches!(
            session.transform_each(
                &[
                    (vec![added], shift(5.0, 0.0)),
                    (old.clone(), shift(5.0, 0.0)),
                ],
                TransformLabel::Align,
            ),
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
        assert_eq!(
            (session.version(), live(&session, 0), live(&session, 1)),
            before
        );
        // 新加的照样能动
        session
            .transform_each(&[(vec![added], shift(5.0, 0.0))], TransformLabel::Align)
            .unwrap();
        assert_eq!(last_label(&session), "对齐 1 个对象");
    });
}

#[test]
fn identity_items_are_skipped() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE]));
        let ids = ids(&mut session, 0);
        session.transform(&ids, shift(1.0, 0.0)).unwrap();
        session.undo().unwrap();
        let state = |session: &Session<'_>| {
            (
                session.version(),
                labels(session),
                session.can_redo(),
                live(session, 0),
            )
        };
        let before = state(&session);

        // 全是单位矩阵：什么也不做，重做栈还在
        let change = session
            .transform_each(
                &[
                    (vec![ids[0]], Matrix::IDENTITY),
                    (vec![ids[1]], Matrix::IDENTITY),
                ],
                TransformLabel::Align,
            )
            .unwrap();
        assert!(change.pages.is_empty() && !change.pages_changed);
        assert_eq!(change.version, before.0);
        assert_eq!(state(&session), before);
        assert!(matches!(
            session.transform_each(
                &[(vec![ObjectId(9999)], Matrix::IDENTITY)],
                TransformLabel::Align
            ),
            Err(EditError::NoObject(_))
        ));

        // 单位矩阵的项里有锁着的也不碍事：它不动
        session.set_meta(&[ids[1]], None, Some(true)).unwrap();
        let held = live(&session, 0)[1];
        let change = session
            .transform_each(
                &[
                    (vec![ids[0]], shift(0.0, -10.0)),
                    (vec![ids[1]], Matrix::IDENTITY),
                ],
                TransformLabel::Distribute,
            )
            .unwrap();
        assert_eq!(change.pages[0].modified, [ids[0]]);
        assert_eq!(last_label(&session), "分布 1 个对象");
        assert_eq!(live(&session, 0)[1], held);
    });
}

#[test]
fn history_names_what_was_done() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE]));
        let ids = ids(&mut session, 0);
        let both = |matrix| vec![(ids.clone(), matrix)];
        for (matrix, label, expected) in [
            (shift(1.0, 0.0), TransformLabel::Transform, "移动 2 个对象"),
            (
                rotate(5.0, (50.0, 50.0)),
                TransformLabel::Transform,
                "变换 2 个对象",
            ),
            (shift(1.0, 0.0), TransformLabel::Align, "对齐 2 个对象"),
            (shift(1.0, 0.0), TransformLabel::Distribute, "分布 2 个对象"),
            (
                scale(-1.0, 1.0, (50.0, 50.0)),
                TransformLabel::Flip,
                "翻转 2 个对象",
            ),
        ] {
            session.transform_each(&both(matrix), label).unwrap();
            assert_eq!(last_label(&session), expected);
        }
    });
}

// ---- 哪些对象能怎么变 ----

#[test]
fn barcodes_refuse_flipping_and_skewing() {
    /// 对象清单里说它是斜着放的条码。
    fn tilted(session: &mut Session<'_>, page: usize, id: ObjectId) -> bool {
        let list = session.objects(page).unwrap();
        list.iter().find(|object| object.id == id).unwrap().tilted
    }
    with_lib(|lib| {
        let mut session = Session::create(lib).unwrap();
        let kinds = [
            ComponentKind::Code128,
            ComponentKind::Qr,
            ComponentKind::Gs1128,
            ComponentKind::Code39,
            ComponentKind::Ean13,
            ComponentKind::UpcA,
            ComponentKind::Itf14,
            ComponentKind::DataMatrix,
            ComponentKind::Pdf417,
        ];
        for (page, kind) in kinds.into_iter().enumerate() {
            session.add_blank_page(400.0, 400.0).unwrap();
            assert!(kind.is_barcode());
            let (id, _) = session
                .place_component(page, &component(kind), (120.0, 250.0))
                .unwrap();
            let c = center(&mut session, page, id);
            let name = kind.name();
            let before = live(&session, page);
            let version = session.version();
            for (matrix, message) in [
                (scale(-1.0, 1.0, c), FLIP_REFUSED),
                (scale(1.0, -1.0, c), FLIP_REFUSED),
                (scale(-1.5, 1.5, c), FLIP_REFUSED),
                (skew(0.2, c), SKEW_REFUSED),
                (turn_about(linear(1.0, -0.3, 0.0, 1.0), c), SKEW_REFUSED),
            ] {
                assert_eq!(refusal(session.transform(&[id], matrix)), message, "{name}");
                assert_eq!(
                    refusal(session.transform_each(&[(vec![id], matrix)], TransformLabel::Flip)),
                    message,
                    "{name}"
                );
            }
            assert_eq!(
                (session.version(), live(&session, page)),
                (version, before),
                "{name}"
            );

            // 挪、转、放大、单向拉长（没转过的）都行
            for matrix in [
                shift(3.0, 4.0),
                rotate(90.0, c),
                rotate(180.0, c),
                scale(1.2, 1.2, c),
                scale(1.5, 1.0, c),
                scale(1.0, 0.7, c),
            ] {
                session.transform(&[id], matrix).unwrap();
                session.undo().unwrap();
            }

            // 转过 45° 以后：按页面方向单向拉长会斜，沿它自己的方向拉长不会。对象清单里说得出来
            assert!(!tilted(&mut session, page, id), "{name}");
            session.transform(&[id], rotate(90.0, c)).unwrap();
            assert!(!tilted(&mut session, page, id), "{name}");
            session.undo().unwrap();
            session.transform(&[id], rotate(45.0, c)).unwrap();
            assert!(tilted(&mut session, page, id), "{name}");
            assert_eq!(
                refusal(session.transform(&[id], scale(1.5, 1.0, c))),
                SKEW_REFUSED,
                "{name}"
            );
            let own = turn_about(
                concat(
                    rotate(-45.0, (0.0, 0.0)),
                    Matrix::scale(1.5, 1.0),
                    rotate(45.0, (0.0, 0.0)),
                ),
                c,
            );
            session.transform(&[id], own).unwrap();
            assert_eq!(last_label(&session), "变换 1 个对象");
        }
    });
}

/// 先做 `first` 再做 `second`、`third`。
fn concat(first: Matrix, second: Matrix, third: Matrix) -> Matrix {
    let then = |m: Matrix, n: Matrix| {
        let (a, b) = (n.a * m.a + n.c * m.b, n.b * m.a + n.d * m.b);
        let (c, d) = (n.a * m.c + n.c * m.d, n.b * m.c + n.d * m.d);
        let (e, f) = n.apply(m.e, m.f);
        Matrix { a, b, c, d, e, f }
    };
    then(then(first, second), third)
}

/// 条码和别的对象一起翻：整条不做。已经翻过去的（别的做法弄出来的）翻得回来。
#[test]
fn a_barcode_in_the_selection_stops_the_flip_and_a_mirrored_one_can_be_turned_back() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE]));
        let text = ids(&mut session, 0)[1];
        let (code, _) = session
            .place_component(0, &component(ComponentKind::Code128), (20.0, 100.0))
            .unwrap();
        let before = live(&session, 0);
        assert_eq!(
            refusal(session.transform(&[text, code], scale(-1.0, 1.0, (100.0, 100.0)))),
            FLIP_REFUSED
        );
        assert_eq!(live(&session, 0), before, "文字也没翻");

        let c = center(&mut session, 0, code);
        {
            let z = session.z_indices(0, &[code]).unwrap()[0];
            let page = session.doc.keep_page(0).unwrap();
            page.object(z)
                .unwrap()
                .transform(scale(-1.0, 1.0, c))
                .unwrap();
            page.generate_content().unwrap();
        }
        session.transform(&[code], scale(-1.0, 1.0, c)).unwrap();
    });
}

/// 文字类组件翻过、斜过以后改参数（内容、大小）：重新生成的那一份沿用原来的矩阵，翻和斜都留着，锚点不动；
/// 保存重开再改一次也一样。所以引擎不拒绝这些组件的翻转、斜切。
#[test]
fn text_components_keep_flips_and_skews_through_updates() {
    with_lib(|lib| {
        let mut session = Session::create(lib).unwrap();
        let boxed = {
            let mut spec = component(ComponentKind::Text);
            spec.content = "Boxed text that wraps".to_owned();
            spec.extra
                .insert("boxWidth".to_owned(), OwnedValue::Number(120.0));
            spec
        };
        let specs = [
            component(ComponentKind::Text),
            boxed,
            component(ComponentKind::Date),
            component(ComponentKind::Checkbox),
            component(ComponentKind::Serial),
            component(ComponentKind::Container),
            component(ComponentKind::BlNo),
            component(ComponentKind::Awb),
            component(ComponentKind::AmountWords),
            component(ComponentKind::TextStamp),
        ];
        let mut placed = Vec::new();
        for spec in specs {
            let page = placed.len();
            session.add_blank_page(600.0, 600.0).unwrap();
            let id = match session.place_component(page, &spec, (200.0, 400.0)) {
                Ok((id, _)) => id,
                // 没有中文字体的机器上生成不了（大写金额、文字章）
                Err(EditError::Component(problem)) if problem.message.contains("字体") => {
                    eprintln!("跳过 {}：{}", spec.kind.name(), problem.message);
                    session.add_blank_page(10.0, 10.0).unwrap();
                    placed.push(None);
                    continue;
                }
                Err(error) => panic!("{}：{error}", spec.kind.name()),
            };
            let c = center(&mut session, page, id);
            session
                .transform_each(&[(vec![id], scale(-1.0, 1.0, c))], TransformLabel::Flip)
                .unwrap();
            session.transform(&[id], skew(0.25, c)).unwrap();
            placed.push(Some((id, spec)));
        }

        let check = |session: &mut Session<'_>, placed: &[Option<(ObjectId, ComponentSpec)>]| {
            for (page, entry) in placed.iter().enumerate() {
                let Some((id, spec)) = entry else {
                    continue;
                };
                let name = spec.kind.name();
                let (matrix, anchor) = placement(session, page, *id, spec);
                assert!(
                    matrix.a * matrix.d - matrix.b * matrix.c < 0.0,
                    "{name}：翻着的 {matrix:?}"
                );
                let mut changed = spec.clone();
                changed.size *= 1.25;
                if spec.kind == ComponentKind::Text {
                    changed.content = "Changed".to_owned();
                }
                let before = bounds(session, page, *id);
                session.update_component(*id, &changed).unwrap();
                let (after, moved) = placement(session, page, *id, &changed);
                for (got, want) in [
                    (after.a, matrix.a),
                    (after.b, matrix.b),
                    (after.c, matrix.c),
                    (after.d, matrix.d),
                ] {
                    assert!(
                        (got - want).abs() < 1e-4,
                        "{name}：{after:?} 原来 {matrix:?}"
                    );
                }
                assert!(
                    (moved.0 - anchor.0).abs() < 0.05 && (moved.1 - anchor.1).abs() < 0.05,
                    "{name}：锚点 {anchor:?} → {moved:?}"
                );
                // 改大了：框变高了（有框的文本框宽不变，只看没挪）
                if spec.kind != ComponentKind::Text {
                    let grown = bounds(session, page, *id);
                    assert!(
                        grown.height() > before.height() * 1.1,
                        "{name}：{before:?} → {grown:?}"
                    );
                }
                session.undo().unwrap();
                let (again, back) = placement(session, page, *id, spec);
                assert_eq!((again, back), (matrix, anchor), "{name}：撤销换回原来那个");
            }
        };
        check(&mut session, &placed);

        let saved = session.save_full().unwrap();
        let mut reopened = open(lib, saved.bytes.to_vec());
        for (page, entry) in placed.iter_mut().enumerate() {
            if let Some((id, spec)) = entry {
                *id = ids(&mut reopened, page)[0];
                let c = center(&mut reopened, page, *id);
                assert!(matches!(
                    reopened.update_component(*id, spec),
                    Ok(change) if change.pages.is_empty()
                ));
                assert!(c.0.is_finite());
            }
        }
        check(&mut reopened, &placed);
    });
}

/// 组件对象现在的矩阵和锚点。
fn placement(
    session: &Session<'_>,
    page: usize,
    id: ObjectId,
    spec: &ComponentSpec,
) -> (Matrix, (f32, f32)) {
    let z = session.z_indices(page, &[id]).unwrap()[0];
    let page_obj = session.doc.keep_page(page).unwrap();
    let object = page_obj.object(z).unwrap();
    let anchor = Placement::of(&page_obj, &object, spec).unwrap().anchor();
    (object.matrix().unwrap(), anchor)
}

/// 引用页码的文本跟着序号组件重新生成时，翻过的样子也留着。
#[test]
fn a_flipped_text_stays_flipped_when_the_page_number_changes() {
    with_lib(|lib| {
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(400.0, 400.0).unwrap();
        let mut text = component(ComponentKind::Text);
        text.content = "Page {n} of {N}".to_owned();
        let serial = component(ComponentKind::Serial);
        let (number, _) = session.place_component(0, &serial, (20.0, 380.0)).unwrap();
        let (id, _) = session.place_component(0, &text, (100.0, 200.0)).unwrap();
        let c = center(&mut session, 0, id);
        session.transform(&[id], scale(1.0, -1.0, c)).unwrap();
        let (before, _) = placement(&session, 0, id, &text);
        let mut changed = serial.clone();
        changed
            .extra
            .insert("start".to_owned(), OwnedValue::Number(12.0));
        session.update_component(number, &changed).unwrap();
        let (after, _) = placement(&session, 0, id, &text);
        assert_eq!(
            (after.a, after.b, after.c, after.d),
            (before.a, before.b, before.c, before.d)
        );
        assert!(after.d < 0.0);
    });
}

// ---- 剪切、画的图形 ----

/// 被文字剪着的对象和剪它的文字用同一个矩阵一起动，剪切才跟着走；没被剪着的对象不受影响。
#[test]
fn a_text_clip_follows_only_with_the_same_matrix() {
    with_lib(|lib| {
        let mut session = open(
            lib,
            document(&[
                "q BT /F1 60 Tf 7 Tr 20 20 Td (XX) Tj ET 1 0 0 rg 0 0 120 90 re f Q \
                        q 0 1 0 rg 150 150 20 20 re f Q",
            ]),
        );
        let ids = ids(&mut session, 0);
        let (text, rect, other) = (ids[0], ids[1], ids[2]);
        let (one, two) = (shift(1.0, 0.0), shift(2.0, 0.0));
        let stays = |session: &mut Session<'_>, moves: &[(ObjectId, Matrix)]| {
            session
                .clip_stays_each(moves)
                .unwrap()
                .into_iter()
                .collect::<Vec<_>>()
        };
        assert!(stays(&mut session, &[(text, one), (rect, one), (other, one)]).is_empty());
        // 上面那个方块没被文字剪着，怎么动都跟着走
        assert!(stays(&mut session, &[(text, one), (other, two)]).is_empty());
        assert_eq!(stays(&mut session, &[(text, one), (rect, two)]), [rect]);
        assert_eq!(stays(&mut session, &[(rect, one)]), [rect]);
        assert!(stays(&mut session, &[(text, one)]).is_empty());
        assert!(stays(&mut session, &[(other, one)]).is_empty());
    });
}

// ---- 渐变字 ----

const GRADIENT_CUT: &str = "这块渐变是用文字剪出来的，和那行文字一起选中再移动";
const GRADIENT_UNREADABLE: &str =
    "这一页的内容流解释不了，看不出这块渐变是不是用文字剪出来的，没有改";
const WHITE: [u8; 4] = [255, 255, 255, 255];

#[test]
fn a_gradient_cut_by_text_only_moves_with_its_text() {
    with_lib(|lib| {
        // 两个渐变字，各是一行当剪切用的文字、接着一块渐变
        let mut session = open(
            lib,
            document(&["q BT /F1 60 Tf 7 Tr 20 20 Td (XX) Tj ET /Sh1 sh Q \
                        q BT /F1 60 Tf 7 Tr 20 130 Td (XX) Tj ET /Sh1 sh Q"]),
        );
        let ids = ids(&mut session, 0);
        let (lower, text, gradient) = (ids[0], ids[2], ids[3]);
        session
            .transform(&[text, gradient], shift(1.0, 0.0))
            .unwrap();
        session.undo().unwrap();
        let state = |session: &Session<'_>| {
            (
                session.version(),
                labels(session),
                session.can_redo(),
                live(session, 0),
                shown(session, 0),
            )
        };
        let before = state(&session);

        let down = shift(0.0, -10.0);
        assert_eq!(refusal(session.transform(&[gradient], down)), GRADIENT_CUT);
        // 一起挪的是别的文字，不管用
        assert_eq!(
            refusal(session.transform(&[lower, gradient], down)),
            GRADIENT_CUT
        );
        assert_eq!(
            refusal(session.transform_each(&[(vec![gradient], down)], TransformLabel::Flip)),
            GRADIENT_CUT
        );
        // 和文字用了不同的矩阵：对齐、分布时本来就一起选着，说法不一样
        for label in [TransformLabel::Align, TransformLabel::Distribute] {
            assert_eq!(
                refusal(session.transform_each(
                    &[(vec![text], down), (vec![gradient], shift(0.0, -20.0))],
                    label,
                )),
                "用文字剪切的对象和剪它的文字不能分开对齐、分布，没有改"
            );
        }
        assert_eq!(
            state(&session),
            before,
            "文档、画面、版本号、撤销记录都没变"
        );

        // 和剪它的那行文字一起挪就行，下面那个渐变字不动
        session
            .transform(&[text, gradient], shift(100.0, 0.0))
            .unwrap();
        let moved = shown(&session, 0);
        assert_eq!(pixel(&moved, 190, 10), WHITE, "没有铺出字外");
        assert_eq!(pixel(&moved, 40, 150), WHITE, "原处没有了");
        let look = &before.4;
        assert_eq!(pixel(&moved, 140, 150), pixel(look, 40, 150), "挪过去了");
        assert_eq!(pixel(&moved, 40, 40), pixel(look, 40, 40), "下面那个没动");
        session.undo().unwrap();
        assert_eq!(&shown(&session, 0), look);

        // 两项用同一个矩阵也算一起挪
        let right = shift(100.0, 0.0);
        session
            .transform_each(
                &[(vec![text], right), (vec![gradient], right)],
                TransformLabel::Align,
            )
            .unwrap();
        assert_eq!(shown(&session, 0), moved);
    });
}

/// 剪切里没有文字的渐变、里面画着渐变的内容组，单独挪照旧，剪切不会丢。
#[test]
fn other_gradients_and_groups_still_move_alone() {
    with_lib(|lib| {
        // 下面有当剪切用的文字，渐变自己的剪切是个矩形
        let mut session = open(
            lib,
            document(&[
                "q BT /F1 60 Tf 7 Tr 20 20 Td (XX) Tj ET Q q 20 120 60 60 re W n /Sh1 sh Q",
            ]),
        );
        let gradient = ids(&mut session, 0)[1];
        session.transform(&[gradient], shift(100.0, 0.0)).unwrap();
        let moved = shown(&session, 0);
        assert_ne!(pixel(&moved, 150, 150), WHITE, "剪切跟着走");
        assert_eq!(pixel(&moved, 50, 150), WHITE);
        assert_eq!(pixel(&moved, 190, 10), WHITE);

        // 内容组里画着渐变、外面用文字剪切：变换内容组不动外面的剪切
        let mut session = open(
            lib,
            document(&["q BT /F1 90 Tf 7 Tr 20 100 Td (XX) Tj ET /Fm1 Do Q"]),
        );
        let form = ids(&mut session, 0)[1];
        session.transform(&[form], shift(0.0, -60.0)).unwrap();
        let saved = open(lib, session.save_full().unwrap().bytes.to_vec());
        for bitmap in [shown(&session, 0), shown(&saved, 0)] {
            assert_eq!(pixel(&bitmap, 190, 10), WHITE, "没有铺出字外");
            assert_ne!(pixel(&bitmap, 50, 132), WHITE, "剪切留在原处");
        }
    });
}

/// 页面解释不下去（这里是 DCT 内联图像）时看不出渐变是不是用文字剪的，也拒绝。
#[test]
fn a_gradient_on_an_unreadable_page_stays_put() {
    with_lib(|lib| {
        let mut session = open(
            lib,
            document(&[
                "q BT /F1 60 Tf 7 Tr 20 20 Td (XX) Tj ET Q q 20 120 60 60 re W n /Sh1 sh Q \
                        BI /W 1 /H 1 /CS /G /BPC 8 /F /DCT ID x EI",
            ]),
        );
        let gradient = ids(&mut session, 0)[1];
        assert!(session.parse_page(0).unwrap().is_none());
        // 这样的页在公开接口上先过不了页面保真校验；下面直接查这一步自己的拒绝
        assert!(matches!(
            session.transform(&[gradient], shift(10.0, 0.0)),
            Err(EditError::PageNotEditable { page: 0, .. })
        ));
        let moves = [(gradient, shift(10.0, 0.0))];
        let clips = session.text_clips([gradient]).unwrap();
        let stays = session.stays_in(&clips, &moves).unwrap();
        assert!(stays.contains(&gradient));
        assert_eq!(
            refusal(session.ensure_moves_keep_clips(
                &clips,
                &moves,
                &stays,
                TransformLabel::Transform
            )),
            GRADIENT_UNREADABLE
        );
    });
}

#[test]
fn drawn_shapes_are_rebuilt_each_with_its_own_matrix() {
    with_lib(|lib| {
        let mut session = open(lib, document(&[PAGE]));
        let (left, _) = session.insert_shape(0, &rectangle(20.0, 20.0)).unwrap();
        let (right, _) = session.insert_shape(0, &rectangle(100.0, 100.0)).unwrap();
        let before = live(&session, 0);
        let items = [
            (vec![left], scale(2.0, 1.0, (20.0, 20.0))),
            (vec![right], scale(1.0, 3.0, (100.0, 100.0))),
        ];
        session
            .transform_each(&items, TransformLabel::Transform)
            .unwrap();
        // 形状按显示坐标画（左上角起），外框在用户空间里是 [20, 160, 50, 180]、[100, 80, 130, 100]
        for (id, expected) in [
            (left, [20.0, 160.0, 80.0, 180.0]),
            (right, [100.0, 40.0, 130.0, 100.0]),
        ] {
            let b = bounds(&mut session, 0, id);
            for (got, want) in [b.left, b.bottom, b.right, b.top].into_iter().zip(expected) {
                assert!((got - want).abs() < 0.01, "{b:?} 应该是 {expected:?}");
            }
            let z = session.z_indices(0, &[id]).unwrap()[0];
            let page = session.doc.keep_page(0).unwrap();
            let object = page.object(z).unwrap();
            assert_eq!(object.stroke_width(), Some(2.0), "线的粗细不变");
            assert_eq!(object.matrix(), Some(Matrix::IDENTITY), "按点重新生成");
        }
        session.undo().unwrap();
        assert_eq!(live(&session, 0), before);
    });
}

// ---- 用时 ----

/// 一页 1000 个方块各挪各的：查锁定、查页面都只做一遍，内容流整批写一次。
#[test]
fn a_thousand_items_are_quick() {
    with_lib(|lib| {
        let squares: String = (0..1000)
            .map(|i| {
                let (x, y) = ((i % 40) * 5, (i / 40) * 7);
                format!("q 0 0 1 rg {x} {y} 3 3 re f Q ")
            })
            .collect();
        let mut session = open(lib, document(&[&squares]));
        let ids = ids(&mut session, 0);
        assert_eq!(ids.len(), 1000);
        assert_eq!(session.check_fidelity(0).unwrap(), None);
        let items: Vec<_> = ids
            .iter()
            .enumerate()
            .map(|(i, &id)| (vec![id], shift(0.001 * (i + 1) as f32, 1.0)))
            .collect();

        let started = Instant::now();
        session
            .transform_each(&items, TransformLabel::Align)
            .unwrap();
        let done = started.elapsed();
        let started = Instant::now();
        session.undo().unwrap();
        let undone = started.elapsed();
        let started = Instant::now();
        session.redo().unwrap();
        let redone = started.elapsed();
        eprintln!("1000 项：做 {done:?}，撤销 {undone:?}，重做 {redone:?}");
        assert_eq!(last_label(&session), "对齐 1000 个对象");
        assert!(done.as_secs() < 20 && undone.as_secs() < 20 && redone.as_secs() < 20);
    });
}
