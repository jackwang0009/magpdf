//! 批注和表单域的列出、移动、删除（[`super`]）、撤销重做，写文件的每一条路。引擎进程里的另有一遍
//!（`engine/magpdf-engine-proc/tests/e2e.rs`）。

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, ImageEncoder};
use magpdf_content::PdfDocument;
use magpdf_content::pdf::object::{PdfDict, PdfObject};
use magpdf_content::pdf::pages::walk_pages;
use magpdf_ipc::messages::{ANNOT_ITEMS_MAX, AnnotKind, AnnotSummary, FormFieldKind};
use pdfium_sys::{Bitmap, Document, Library, RenderFlags, RenderOptions};

use super::{MAYBE_SIGNATURE, SIGNED_FIELD, XFA_FIELD, label_text};
use crate::edit::{EditError, Session};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    f(&lib);
}

// ---- 样本 ----

/// 红色、绿色的外观流（20×20，画满）。
const RED: usize = 4;
const GREEN: usize = 5;
/// 样本里另加的对象从几号起。
const FIRST: usize = 7;

/// 第 `i` 个另加对象的引用。
fn obj(i: usize) -> String {
    format!("{} 0 R", FIRST + i)
}

fn stream(dict: &str, data: &str) -> String {
    format!(
        "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
        data.len()
    )
}

/// 按先后编号（从 1 起）拼成一份文件，第一个是目录。
fn assemble(objects: &[String], trailer: &str) -> Vec<u8> {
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
            "trailer\n<< /Size {} /Root 1 0 R {trailer} >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

/// 两页 200×200 的文件：1 号目录、2 号页树、3 号第 1 页、4 号红色外观、5 号绿色外观、6 号第 2 页，`objects` 从 7 号起。
#[derive(Default)]
struct Sample {
    objects: Vec<String>,
    /// 第 1 页 `/Annots` 里写的东西；不给时照先后引用 `objects` 里的每一个。
    annots: Option<String>,
    /// 第 2 页 `/Annots` 里写的东西。
    second: String,
    /// 第 1 页页字典、目录字典、trailer 里另外的东西。
    page: String,
    /// 第 2 页页字典里另外的东西。
    second_page: String,
    catalog: String,
    trailer: String,
}

impl Sample {
    fn new(objects: Vec<String>) -> Self {
        Self {
            objects,
            ..Self::default()
        }
    }

    fn build(&self) -> Vec<u8> {
        let annots = self.annots.clone().unwrap_or_else(|| {
            (0..self.objects.len())
                .map(obj)
                .collect::<Vec<_>>()
                .join(" ")
        });
        let page = |annots: &str, more: &str| {
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [{annots}] {more} >>"
            )
        };
        let appearance = |color: &str| {
            stream(
                "/Type /XObject /Subtype /Form /BBox [0 0 20 20]",
                &format!("{color} rg 0 0 20 20 re f"),
            )
        };
        let mut objects = vec![
            format!("<< /Type /Catalog /Pages 2 0 R {} >>", self.catalog),
            "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>".to_owned(),
            page(&annots, &self.page),
            appearance("1 0 0"),
            appearance("0 1 0"),
            page(&self.second, &self.second_page),
        ];
        objects.extend(self.objects.iter().cloned());
        assemble(&objects, &self.trailer)
    }
}

/// 带红色外观的方框。
fn square([l, b, r, t]: [i32; 4], more: &str) -> String {
    format!(
        "<< /Type /Annot /Subtype /Square /Rect [{l} {b} {r} {t}] /AP << /N {RED} 0 R >> {more} >>"
    )
}

/// 带绿色外观的文本域控件。
fn field([l, b, r, t]: [i32; 4], more: &str) -> String {
    format!(
        "<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [{l} {b} {r} {t}] /AP << /N {GREEN} 0 R >> \
         {more} >>"
    )
}

// ---- 会话里看 ----

fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn saved(session: &Session<'_>) -> Vec<u8> {
    session.save_full().unwrap().bytes.to_vec()
}

fn list(session: &mut Session<'_>, page: usize) -> Vec<AnnotSummary> {
    session.annots(page).unwrap()
}

fn ids(session: &mut Session<'_>, page: usize) -> Vec<u32> {
    list(session, page).iter().map(|annot| annot.id).collect()
}

/// 会话里第 `page` 页 `/Annots` 第 `index` 项：框、标志、私有键（没有这个键是 `None`）。
fn state(session: &mut Session<'_>, page: usize, index: usize) -> ([f32; 4], i32, Option<String>) {
    let page = session.page(page).unwrap();
    let annot = page.annot(index).unwrap();
    let rect = annot.rect().unwrap();
    let mark = annot
        .has_key(c"MagAnnot")
        .then(|| annot.string(c"MagAnnot"));
    (
        [rect.left, rect.bottom, rect.right, rect.top],
        annot.flags(),
        mark,
    )
}

fn rect_of(session: &mut Session<'_>, page: usize, index: usize) -> [f32; 4] {
    state(session, page, index).0
}

fn mark_of(session: &mut Session<'_>, page: usize, index: usize) -> Option<String> {
    state(session, page, index).2
}

fn labels(session: &Session<'_>) -> Vec<String> {
    session
        .history()
        .entries
        .into_iter()
        .map(|entry| entry.label)
        .collect()
}

// ---- 画面 ----

/// 会话里现在的第 `page` 页画出来（72 dpi，带批注）。
fn screen(session: &mut Session<'_>, page: usize) -> Bitmap {
    let page = session.page(page).unwrap();
    page.render(RenderOptions {
        flags: RenderFlags::ANNOT,
        ..RenderOptions::dpi(72.0)
    })
    .unwrap()
}

// 像素是 BGRA
fn red([b, g, r, _]: [u8; 4]) -> bool {
    r > 200 && g < 60 && b < 60
}

fn green([b, g, r, _]: [u8; 4]) -> bool {
    g > 200 && r < 60 && b < 60
}

fn painted([b, g, r, _]: [u8; 4]) -> bool {
    r.min(g).min(b) < 240
}

/// 符合的像素的外接框 `[左, 上, 右, 下]`（像素，右、下不含）。
fn ink_box(bitmap: &Bitmap, wanted: fn([u8; 4]) -> bool) -> Option<[f32; 4]> {
    let mut found: Option<[u32; 4]> = None;
    for y in 0..bitmap.height() {
        for x in 0..bitmap.width() {
            if wanted(bitmap.pixel(x, y)) {
                let [left, top, right, bottom] = found.unwrap_or([x, y, x + 1, y + 1]);
                found = Some([left.min(x), top.min(y), right.max(x + 1), bottom.max(y + 1)]);
            }
        }
    }
    found.map(|sides| sides.map(|side| side as f32))
}

/// PDF 用户空间的框在 200×200、转了 `rotation` 度的页面画出来（72 dpi）占哪些像素，`[左, 上, 右, 下]`。
fn on_screen([l, b, r, t]: [f32; 4], rotation: i32) -> [f32; 4] {
    let map = |x: f32, y: f32| match rotation {
        0 => (x, 200.0 - y),
        90 => (y, x),
        180 => (200.0 - x, y),
        _ => (200.0 - y, 200.0 - x),
    };
    let (a, c) = (map(l, b), map(r, t));
    [a.0.min(c.0), a.1.min(c.1), a.0.max(c.0), a.1.max(c.1)]
}

fn near(actual: [f32; 4], expected: [f32; 4]) -> bool {
    actual
        .iter()
        .zip(expected)
        .all(|(a, e)| (a - e).abs() <= 1.5)
}

// ---- 写出的文件里看（读写层） ----

/// 从目录、信息字典出发引用得到的字典（流的字典也算）。
fn reachable(pdf: &PdfDocument) -> Vec<PdfDict> {
    let mut found = Vec::new();
    let mut seen = BTreeSet::new();
    let mut stack: Vec<PdfObject> = [b"Root".as_slice(), b"Info"]
        .iter()
        .filter_map(|key| pdf.trailer_dict().get(key).cloned())
        .collect();
    while let Some(object) = stack.pop() {
        match object {
            PdfObject::Ref(number, _) => {
                if seen.insert(number) {
                    stack.extend(pdf.object(number));
                }
            }
            PdfObject::Array(items) => stack.extend(items),
            other => {
                if let Some(dict) = other.as_dict() {
                    stack.extend(dict.iter().map(|(_, value)| value.clone()));
                    found.push(dict.clone());
                }
            }
        }
    }
    found
}

/// 这些字典里 `/NM`、`/T` 的字。
fn names(dicts: &[PdfDict]) -> BTreeSet<String> {
    dicts
        .iter()
        .flat_map(|dict| {
            [b"NM".as_slice(), b"T"]
                .into_iter()
                .filter_map(|key| match dict.get(key) {
                    Some(PdfObject::Str(bytes)) => {
                        Some(String::from_utf8_lossy(bytes).into_owned())
                    }
                    _ => None,
                })
        })
        .collect()
}

/// 第 `page` 页 `/Annots` 的各项。
fn file_annots(pdf: &PdfDocument, page: usize) -> Vec<PdfDict> {
    let info = walk_pages(pdf).swap_remove(page).unwrap();
    let Some(PdfObject::Array(items)) = pdf.resolve(info.dict.get(b"Annots")) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| pdf.resolve(Some(item))?.as_dict().cloned())
        .collect()
}

fn numbers(pdf: &PdfDocument, dict: &PdfDict, key: &[u8]) -> Vec<f64> {
    match pdf.resolve(dict.get(key)) {
        Some(PdfObject::Array(items)) => items
            .iter()
            .filter_map(|item| pdf.resolve(Some(item))?.as_f64())
            .collect(),
        _ => Vec::new(),
    }
}

/// 写出的文件第 `page` 页各个批注的 `/Rect`。
fn file_rects(bytes: &[u8], page: usize) -> Vec<Vec<f64>> {
    let pdf = PdfDocument::load(bytes.to_vec()).unwrap();
    file_annots(&pdf, page)
        .iter()
        .map(|annot| numbers(&pdf, annot, b"Rect"))
        .collect()
}

fn contains(bytes: &[u8], word: &str) -> bool {
    bytes.windows(word.len()).any(|w| w == word.as_bytes())
}

// ---- 列出 ----

#[test]
fn only_what_is_on_screen_is_listed_and_ids_are_positions_in_annots() {
    with_lib(|lib| {
        let mut sample = Sample::new(vec![
            square([20, 20, 40, 40], "/Contents (  first\\r\\n   note )"),
            "<< /Type /Annot /Subtype /Link /Rect [100 100 150 120] /Border [0 0 1] >>".to_owned(),
            format!(
                "<< /Type /Annot /Subtype /Popup /Rect [60 60 90 90] /Parent {} >>",
                obj(0)
            ),
            square([20, 60, 40, 80], "/F 2"),
            square([20, 90, 40, 110], "/F 32"),
            square([10, 10, 10, 30], ""),
            "null".to_owned(),
            "42".to_owned(),
            field([60, 20, 120, 40], "/T <FEFF65368D274EBA>"),
            square([150, 20, 180, 50], "/F 4"),
        ]);
        // 直接写着的字典、指向没有的对象的引用也占一个号
        let direct = format!(
            "<< /Type /Annot /Subtype /Square /Rect [150 150 170 170] /AP << /N {RED} 0 R >> >>"
        );
        let first: Vec<String> = (0..9).map(obj).collect();
        sample.annots = Some(format!("{} {direct} 999 0 R {}", first.join(" "), obj(9)));
        let mut session = open(lib, sample.build());

        let listed = list(&mut session, 0);
        let numbers: Vec<u32> = listed.iter().map(|annot| annot.id).collect();
        assert_eq!(numbers, [0, 8, 9, 11]);
        assert_eq!(
            listed[0],
            AnnotSummary {
                id: 0,
                kind: AnnotKind::Square,
                rect: [20.0, 20.0, 40.0, 40.0],
                text: Some("first note".to_owned()),
                field: None,
                fixed: None,
            }
        );
        assert_eq!(
            listed[1],
            AnnotSummary {
                id: 8,
                kind: AnnotKind::Widget,
                rect: [60.0, 20.0, 120.0, 40.0],
                text: Some("收货人".to_owned()),
                field: Some(FormFieldKind::Text),
                fixed: None,
            }
        );
        assert_eq!(listed[2].rect, [150.0, 150.0, 170.0, 170.0]);
        assert_eq!(listed[3].rect, [150.0, 20.0, 180.0, 50.0]);
        // 列出不是修改
        assert_eq!(session.version(), 0);
        assert!(labels(&session).is_empty());
    });
}

#[test]
fn listed_text_is_the_start_of_the_contents_or_field_name() {
    assert_eq!(
        label_text("  a \t\r\n b\u{200B}c  "),
        Some("a bc".to_owned())
    );
    assert_eq!(label_text(&"字".repeat(50)), Some("字".repeat(40)));
    assert_eq!(
        label_text(&format!("{} x", "a".repeat(39))),
        Some("a".repeat(39))
    );
    assert_eq!(label_text(" \u{FEFF}\u{E000} "), None);
}

#[test]
fn rotated_pages_list_the_box_where_each_annotation_is_drawn() {
    with_lib(|lib| {
        for rotation in [0, 90, 180, 270] {
            // 16 是 NoRotate
            for flags in [0, 16] {
                let mut sample =
                    Sample::new(vec![square([60, 100, 100, 120], &format!("/F {flags}"))]);
                sample.page = format!("/Rotate {rotation}");
                let mut session = open(lib, sample.build());
                let rect = list(&mut session, 0)[0].rect;
                let drawn = ink_box(&screen(&mut session, 0), red).unwrap();
                assert!(
                    near(on_screen(rect, rotation), drawn),
                    "rotate {rotation} /F {flags}: {rect:?} 画在 {drawn:?}"
                );
            }
        }
    });
}

#[test]
fn widgets_are_listed_where_the_form_layer_draws_them() {
    with_lib(|lib| {
        for rotation in [0, 90, 180, 270] {
            // Print、NoRotate：拍平时不看 NoRotate
            let mut sample = Sample::new(vec![field([60, 100, 100, 120], "/F 20")]);
            sample.page = format!("/Rotate {rotation}");
            sample.catalog = format!("/AcroForm << /Fields [{}] >>", obj(0));
            let mut session = open(lib, sample.build());
            let rect = list(&mut session, 0)[0].rect;
            assert_eq!(rect, [60.0, 100.0, 100.0, 120.0]);
            let layer = session.screen_forms(0).unwrap().unwrap();
            let layer = Document::load_bytes(lib, layer, None).unwrap();
            let bitmap = layer
                .load_page(0)
                .unwrap()
                .render(RenderOptions::dpi(72.0))
                .unwrap();
            let drawn = ink_box(&bitmap, green).unwrap();
            assert!(
                near(on_screen(rect, rotation), drawn),
                "rotate {rotation}: {drawn:?}"
            );

            // 挪了画在新位置，删了这一层就不画了
            session.move_annots(0, &[0], (20.0, -30.0)).unwrap();
            let moved = list(&mut session, 0)[0].rect;
            assert_eq!(moved, [80.0, 70.0, 120.0, 90.0]);
            let layer = session.screen_forms(0).unwrap().unwrap();
            let layer = Document::load_bytes(lib, layer, None).unwrap();
            let bitmap = layer
                .load_page(0)
                .unwrap()
                .render(RenderOptions::dpi(72.0))
                .unwrap();
            let drawn = ink_box(&bitmap, green).unwrap();
            assert!(
                near(on_screen(moved, rotation), drawn),
                "rotate {rotation} 挪过: {drawn:?}"
            );
            session.delete_annots(0, &[0]).unwrap();
            assert!(session.screen_forms(0).unwrap().is_none());
        }
    });
}

// ---- 移动、删除、撤销 ----

#[test]
fn moves_add_up_in_the_private_key_and_undo_empties_it() {
    with_lib(|lib| {
        let sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            square([100, 100, 130, 120], ""),
        ]);
        let mut session = open(lib, sample.build());
        let before = screen(&mut session, 0);

        let change = session.move_annots(0, &[0], (10.0, 5.0)).unwrap();
        assert_eq!(change.pages.len(), 1);
        assert!(change.pages[0].annots && change.pages[0].modified.is_empty());
        let area = change.pages[0].area.unwrap();
        assert_eq!(
            [area.left, area.bottom, area.right, area.top],
            [20.0, 20.0, 50.0, 45.0]
        );
        session.move_annots(0, &[1, 0], (-3.0, 2.5)).unwrap();
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some("M 7 7.5"));
        assert_eq!(mark_of(&mut session, 0, 1).as_deref(), Some("M -3 2.5"));
        assert_eq!(rect_of(&mut session, 0, 0), [27.0, 27.5, 47.0, 47.5]);
        assert_eq!(labels(&session), ["移动批注", "移动 2 个批注和表单域"]);

        session.undo().unwrap();
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some("M 10 5"));
        assert_eq!(mark_of(&mut session, 0, 1).as_deref(), Some(""));
        session.undo().unwrap();
        assert_eq!(rect_of(&mut session, 0, 0), [20.0, 20.0, 40.0, 40.0]);
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some(""));
        assert_eq!(screen(&mut session, 0).bgra(), before.bgra());

        session.redo().unwrap();
        session.redo().unwrap();
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some("M 7 7.5"));
        // 挪回原处的不记位移
        session.move_annots(0, &[0], (-7.0, -7.5)).unwrap();
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some(""));
        assert_eq!(rect_of(&mut session, 0, 0), [20.0, 20.0, 40.0, 40.0]);
    });
}

#[test]
fn deleting_takes_the_replies_along_and_undo_brings_them_back() {
    with_lib(|lib| {
        let reply = |to: usize, x: i32, more: &str| {
            square([x, 20, x + 15, 35], &format!("/IRT {} {more}", obj(to)))
        };
        let sample = Sample::new(vec![
            square([20, 150, 40, 170], "/F 4"),
            reply(0, 20, ""),
            reply(1, 40, ""),
            square([150, 150, 170, 170], ""),
            format!(
                "<< /Type /Annot /Subtype /Popup /Rect [60 60 90 90] /Parent {} >>",
                obj(0)
            ),
            // 作者藏着的回复
            reply(0, 60, "/F 2"),
            // 回复第 3 个的，留着
            reply(3, 80, ""),
        ]);
        let mut session = open(lib, sample.build());
        assert_eq!(ids(&mut session, 0), [0, 1, 2, 3, 6]);

        // 先删回复的回复，再删根：删过的不再动，记着的原来的 /F 不被盖掉
        session.delete_annots(0, &[2]).unwrap();
        session.delete_annots(0, &[0]).unwrap();
        assert_eq!(ids(&mut session, 0), [3, 6]);
        assert_eq!(labels(&session), ["删除批注", "删除批注"]);
        for (index, mark) in [(0, "D 4"), (1, "D -"), (2, "D -"), (5, "D 2")] {
            let (_, flags, found) = state(&mut session, 0, index);
            assert_eq!(flags & 2, 2, "第 {index} 项藏着");
            assert_eq!(found.as_deref(), Some(mark), "第 {index} 项");
        }
        assert_eq!(mark_of(&mut session, 0, 3), None);
        assert_eq!(mark_of(&mut session, 0, 4), None);
        assert_eq!(mark_of(&mut session, 0, 6), None);
        assert!(matches!(
            session.delete_annots(0, &[0]),
            Err(EditError::NoAnnot { page: 0, id: 0 })
        ));

        session.undo().unwrap();
        assert_eq!(ids(&mut session, 0), [0, 1, 3, 6]);
        assert_eq!(state(&mut session, 0, 0).1, 4);
        assert_eq!(state(&mut session, 0, 1).1, 0);
        assert_eq!(state(&mut session, 0, 5).1, 2);
        assert_eq!(mark_of(&mut session, 0, 2).as_deref(), Some("D -"));
        session.undo().unwrap();
        assert_eq!(ids(&mut session, 0), [0, 1, 2, 3, 6]);
        session.redo().unwrap();
        session.redo().unwrap();
        assert_eq!(ids(&mut session, 0), [3, 6]);
    });
}

#[test]
fn moving_and_then_deleting_records_both() {
    with_lib(|lib| {
        let sample = Sample::new(vec![square([20, 20, 40, 40], "")]);
        let mut session = open(lib, sample.build());
        session.move_annots(0, &[0], (5.0, 5.0)).unwrap();
        session.delete_annots(0, &[0]).unwrap();
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some("M 5 5 D -"));
        session.undo().unwrap();
        assert_eq!(
            state(&mut session, 0, 0),
            ([25.0, 25.0, 45.0, 45.0], 0, Some("M 5 5".to_owned()))
        );
        session.undo().unwrap();
        assert_eq!(
            state(&mut session, 0, 0),
            ([20.0, 20.0, 40.0, 40.0], 0, Some(String::new()))
        );
    });
}

#[test]
fn rejected_commands_change_nothing() {
    with_lib(|lib| {
        let sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            "<< /Type /Annot /Subtype /Link /Rect [100 100 150 120] >>".to_owned(),
            square([60, 20, 80, 40], "/F 2"),
        ]);
        let mut session = open(lib, sample.build());
        let many: Vec<u32> = (0..=ANNOT_ITEMS_MAX).collect();
        assert!(matches!(
            session.move_annots(0, &[], (1.0, 1.0)),
            Err(EditError::NoTarget)
        ));
        assert!(matches!(
            session.delete_annots(0, &many),
            Err(EditError::Argument(_))
        ));
        assert!(matches!(
            session.move_annots(0, &[0, 0], (1.0, 1.0)),
            Err(EditError::Argument(_))
        ));
        for id in [1, 2, 3, 100] {
            assert!(
                matches!(
                    session.move_annots(0, &[0, id], (1.0, 1.0)),
                    Err(EditError::NoAnnot { page: 0, id: got }) if got == id
                ),
                "{id}"
            );
            assert!(matches!(
                session.delete_annots(0, &[id]),
                Err(EditError::NoAnnot { .. })
            ));
        }
        for delta in [(f32::NAN, 0.0), (0.0, f32::INFINITY)] {
            assert!(matches!(
                session.move_annots(0, &[0], delta),
                Err(EditError::Argument(_))
            ));
        }
        let change = session.move_annots(0, &[0], (0.0, 0.0)).unwrap();
        assert!(change.pages.is_empty());
        assert_eq!(session.version(), 0);
        assert!(labels(&session).is_empty());
        assert_eq!(
            state(&mut session, 0, 0),
            ([20.0, 20.0, 40.0, 40.0], 0, None)
        );
    });
}

#[test]
fn signed_documents_keep_their_signature_fields_in_place() {
    with_lib(|lib| {
        let mut sample = Sample::new(vec![
            // 0 签过的签名域
            format!(
                "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [20 150 90 180] \
                 /AP << /N {GREEN} 0 R >> /V {} >>",
                obj(6)
            ),
            // 1 没写 /FT 的控件，域在上一级
            format!(
                "<< /Type /Annot /Subtype /Widget /Parent {} /Rect [100 150 170 180] \
                 /AP << /N {GREEN} 0 R >> >>",
                obj(2)
            ),
            // 2 上一级的域（不在页面上）
            format!("<< /FT /Tx /T (group) /Kids [{}] >>", obj(1)),
            // 3 文本域
            field([20, 100, 90, 130], "/T (name)"),
            // 4 空的签名域
            format!(
                "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature2) /Rect [100 100 170 130] \
                 /AP << /N {GREEN} 0 R >> >>"
            ),
            // 5 方框
            square([20, 20, 40, 40], ""),
            // 6 签名
            "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached \
             /ByteRange [0 0 0 0] /Contents <00> >>"
                .to_owned(),
        ]);
        sample.annots = Some([0, 1, 3, 4, 5].map(obj).join(" "));
        sample.catalog = format!(
            "/AcroForm << /Fields [{} {} {} {}] /SigFlags 3 >>",
            obj(0),
            obj(2),
            obj(3),
            obj(4)
        );
        let mut session = open(lib, sample.build());
        let listed = list(&mut session, 0);
        let reasons: Vec<Option<&str>> =
            listed.iter().map(|annot| annot.fixed.as_deref()).collect();
        assert_eq!(
            reasons,
            [Some(SIGNED_FIELD), Some(MAYBE_SIGNATURE), None, None, None]
        );
        for chosen in [[0].as_slice(), &[1], &[2, 4, 0]] {
            assert!(
                matches!(
                    session.move_annots(0, chosen, (5.0, 5.0)),
                    Err(EditError::AnnotFixed(_))
                ),
                "{chosen:?}"
            );
            assert!(matches!(
                session.delete_annots(0, chosen),
                Err(EditError::AnnotFixed(_))
            ));
        }
        assert!(labels(&session).is_empty());
        assert_eq!(rect_of(&mut session, 0, 2), [20.0, 100.0, 90.0, 130.0]);
        session.move_annots(0, &[2, 3, 4], (5.0, 5.0)).unwrap();
        session.delete_annots(0, &[2]).unwrap();
        assert_eq!(labels(&session), ["移动 3 个批注和表单域", "删除表单域"]);
    });
}

#[test]
fn xfa_form_fields_cannot_be_moved_or_deleted() {
    with_lib(|lib| {
        let mut sample = Sample::new(vec![
            field([20, 100, 90, 130], ""),
            square([20, 20, 40, 40], ""),
        ]);
        sample.catalog = format!("/AcroForm << /Fields [{}] /XFA (<xdp/>) >>", obj(0));
        let mut session = open(lib, sample.build());
        let listed = list(&mut session, 0);
        assert_eq!(listed[0].fixed.as_deref(), Some(XFA_FIELD));
        assert_eq!(listed[1].fixed, None);
        assert!(matches!(
            session.move_annots(0, &[0], (1.0, 0.0)),
            Err(EditError::AnnotFixed(reason)) if reason == XFA_FIELD
        ));
        session.move_annots(0, &[1], (1.0, 0.0)).unwrap();
    });
}

#[test]
fn moving_leaves_the_appearance_stream_alone() {
    with_lib(|lib| {
        let sample = Sample::new(vec![square([20, 20, 60, 40], "")]);
        let mut session = open(lib, sample.build());
        let before = screen(&mut session, 0);
        session.move_annots(0, &[0], (30.0, 50.0)).unwrap();
        let pdf = PdfDocument::load(saved(&session)).unwrap();
        let annot = &file_annots(&pdf, 0)[0];
        assert_eq!(numbers(&pdf, annot, b"Rect"), [50.0, 70.0, 90.0, 90.0]);
        let appearances = pdf.resolve(annot.get(b"AP")).unwrap();
        let normal = pdf
            .resolve(appearances.as_dict().unwrap().get(b"N"))
            .unwrap();
        let normal = normal.as_dict().unwrap();
        assert_eq!(numbers(&pdf, normal, b"BBox"), [0.0, 0.0, 20.0, 20.0]);
        session.undo().unwrap();
        assert_eq!(screen(&mut session, 0).bgra(), before.bgra());
    });
}

#[test]
fn markup_without_appearance_moves_with_its_quad_points() {
    with_lib(|lib| {
        let sample = Sample::new(vec![
            format!(
                "<< /Type /Annot /Subtype /Highlight /Rect [20 150 80 165] \
                 /QuadPoints [20 165 80 165 20 150 80 150] /C [1 1 0] /Popup {} >>",
                obj(1)
            ),
            format!(
                "<< /Type /Annot /Subtype /Popup /Rect [90 150 150 180] /Parent {} >>",
                obj(0)
            ),
        ]);
        let mut session = open(lib, sample.build());
        let listed = list(&mut session, 0);
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (listed[0].kind, listed[0].rect),
            (AnnotKind::Highlight, [20.0, 150.0, 80.0, 165.0])
        );
        let before = screen(&mut session, 0);
        let drawn = ink_box(&before, painted).unwrap();
        assert!(near(drawn, on_screen(listed[0].rect, 0)), "{drawn:?}");

        let target = [50.0, 110.0, 110.0, 125.0];
        session.move_annots(0, &[0], (30.0, -40.0)).unwrap();
        let shifted = ink_box(&screen(&mut session, 0), painted).unwrap();
        assert!(near(shifted, on_screen(target, 0)), "{shifted:?}");
        assert_eq!(list(&mut session, 0)[0].rect, target);
        // 别的几何量跟着挪了，没有要在存盘时补的
        assert_eq!(mark_of(&mut session, 0, 0), None);
        let quads = session.page(0).unwrap().annot(0).unwrap().quads();
        assert_eq!(
            quads,
            [[50.0, 125.0, 110.0, 125.0, 50.0, 110.0, 110.0, 110.0]]
        );
        assert_eq!(rect_of(&mut session, 0, 1), [120.0, 110.0, 180.0, 140.0]);

        session.undo().unwrap();
        assert_eq!(screen(&mut session, 0).bgra(), before.bgra());
        assert_eq!(rect_of(&mut session, 0, 1), [90.0, 150.0, 150.0, 180.0]);
        session.redo().unwrap();

        // 存盘重开，照新的位置画
        let out = saved(&session);
        assert!(!contains(&out, "MagAnnot"));
        let mut again = open(lib, out);
        let after = ink_box(&screen(&mut again, 0), painted).unwrap();
        assert!(near(after, on_screen(target, 0)), "{after:?}");
    });
}

#[test]
fn history_jumps_report_the_annotations_as_changed() {
    with_lib(|lib| {
        let sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            square([100, 20, 120, 40], ""),
        ]);
        let mut session = open(lib, sample.build());
        session.move_annots(0, &[0], (0.0, 100.0)).unwrap();
        session.delete_annots(0, &[1]).unwrap();
        let change = session.jump(0).unwrap();
        assert!(change.pages[0].annots);
        let area = change.pages[0].area.unwrap();
        assert_eq!(
            [area.left, area.bottom, area.right, area.top],
            [20.0, 20.0, 120.0, 140.0]
        );
        assert_eq!(ids(&mut session, 0), [0, 1]);
        assert_eq!(rect_of(&mut session, 0, 0), [20.0, 20.0, 40.0, 40.0]);
        let change = session.jump(2).unwrap();
        assert!(change.pages[0].annots);
        assert_eq!(ids(&mut session, 0), [0]);
        assert_eq!(session.annot_revision(0), 6);
    });
}

/// 两页共用一条内容流（原有对象改不了）：批注不在内容流里，照样能挪能删。
#[test]
fn annotations_on_pages_whose_content_cannot_be_rewritten_can_still_be_changed() {
    with_lib(|lib| {
        let mut sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            square([60, 20, 80, 40], ""),
            stream("", "0 0 1 rg 100 100 50 50 re f"),
        ]);
        sample.annots = Some(format!("{} {}", obj(0), obj(1)));
        sample.page = format!("/Contents {}", obj(2));
        sample.second_page = format!("/Contents {}", obj(2));
        let mut session = open(lib, sample.build());
        assert!(session.check_fidelity(0).unwrap().is_some());
        session.move_annots(0, &[0], (5.0, 5.0)).unwrap();
        session.delete_annots(0, &[1]).unwrap();
        assert_eq!(file_rects(&saved(&session), 0), [[25.0, 25.0, 45.0, 45.0]]);
    });
}

#[test]
fn documents_that_can_only_be_viewed_refuse_moves_and_deletes() {
    with_lib(|lib| {
        // 加了密（两个口令都是空的）、第 2 页类型写错又补不了：整份只能查看
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [6 0 R] >>",
            "<< /Type /Template /Parent 2 0 R /MediaBox [0 0 200 200] >>",
            "<< /Filter /Standard /V 1 /R 2 /P -4 \
             /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
             /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>",
            "<< /Type /Annot /Subtype /Square /Rect [20 20 40 40] >>",
        ];
        let bytes = assemble(
            &objects.map(str::to_owned),
            "/Encrypt 5 0 R /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]",
        );
        let mut session = open(lib, bytes);
        assert_eq!(ids(&mut session, 0), [0]);
        for result in [
            session.move_annots(0, &[0], (1.0, 0.0)),
            session.delete_annots(0, &[0]),
        ] {
            assert!(matches!(
                result,
                Err(EditError::PageNotEditable { page: 0, reason }) if reason == crate::prepare::BROKEN
            ));
        }
        assert_eq!(session.version(), 0);
    });
}

// ---- 写文件 ----

/// 第 1 页上：0 高亮（带外观、`/QuadPoints`）、1 带弹出框的便签、2 回复它的、3 弹出框、4 表单域、5 方框、
/// 6 没有外观的表单域（打印时要现生成）。
fn write_sample() -> Vec<u8> {
    let mut sample = Sample::new(vec![
        format!(
            "<< /Type /Annot /Subtype /Highlight /NM (moved) /Rect [20 150 80 165] \
             /QuadPoints [20 165 80 165 20 150 80 150] /AP << /N {RED} 0 R >> >>"
        ),
        format!(
            "<< /Type /Annot /Subtype /Text /NM (gone-note) /Contents (gone-text) \
             /Rect [100 150 120 170] /AP << /N {RED} 0 R >> /Popup {} >>",
            obj(3)
        ),
        format!(
            "<< /Type /Annot /Subtype /Text /NM (gone-reply) /Rect [130 150 150 170] \
             /AP << /N {RED} 0 R >> /IRT {} >>",
            obj(1)
        ),
        format!(
            "<< /Type /Annot /Subtype /Popup /NM (gone-popup) /Rect [60 60 90 90] /Parent {} >>",
            obj(1)
        ),
        field([20, 20, 90, 40], "/T (gone-field) /P 3 0 R"),
        square([150, 20, 180, 50], "/NM (kept)"),
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (plain) /V (abc) /DA (/Helv 0 Tf 0 g) \
         /Rect [20 60 90 80] /P 3 0 R >>"
            .to_owned(),
    ]);
    sample.catalog = format!(
        "/AcroForm << /Fields [{} {}] /CO [{}] /DR << /Font << /Helv << /Type /Font \
         /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>",
        obj(4),
        obj(6),
        obj(4)
    );
    sample.build()
}

/// 写出来的文件里：引用得到的字典都没有私有键，删掉的批注引用不到，挪过的高亮在新位置（`/QuadPoints` 一起挪了），
/// 表单的 `/Fields`、`/CO` 里没有删掉的控件。`whole`（整份写的、另存一份的）时字节里也没有这些东西。
fn check_written(lib: &Library, bytes: &[u8], whole: bool, what: &str) {
    if whole {
        for word in ["MagAnnot", "gone-"] {
            assert!(!contains(bytes, word), "{what}: 字节里还有 {word}");
        }
    }
    let pdf = PdfDocument::load(bytes.to_vec()).unwrap();
    let dicts = reachable(&pdf);
    assert!(
        dicts.iter().all(|dict| dict.get(b"MagAnnot").is_none()),
        "{what}: 还带着私有键"
    );
    let names = names(&dicts);
    assert!(
        !names.iter().any(|name| name.starts_with("gone-")),
        "{what}: {names:?}"
    );
    assert!(
        names.contains("kept") && names.contains("moved"),
        "{what}: {names:?}"
    );

    let doc = Document::load_bytes(lib, bytes.to_vec(), None).unwrap();
    let page = doc.load_page(0).unwrap();
    let rects: Vec<[f32; 4]> = (0..page.annot_count())
        .map(|index| {
            let rect = page.annot(index).unwrap().rect().unwrap();
            [rect.left, rect.bottom, rect.right, rect.top]
        })
        .collect();
    assert_eq!(
        rects,
        [
            [50.0, 110.0, 110.0, 125.0],
            [150.0, 20.0, 180.0, 50.0],
            [20.0, 60.0, 90.0, 80.0]
        ],
        "{what}"
    );
    assert_eq!(
        page.annot(0).unwrap().quads(),
        [[50.0, 125.0, 110.0, 125.0, 50.0, 110.0, 110.0, 110.0]],
        "{what}"
    );

    let root = pdf.resolve(pdf.trailer_dict().get(b"Root")).unwrap();
    let form = pdf.resolve(root.as_dict().unwrap().get(b"AcroForm"));
    if let Some(form) = form.as_ref().and_then(PdfObject::as_dict) {
        let count = |key: &[u8]| match pdf.resolve(form.get(key)) {
            Some(PdfObject::Array(items)) => items.len(),
            _ => 0,
        };
        assert_eq!((count(b"Fields"), count(b"CO")), (1, 0), "{what}");
    }
}

#[test]
fn no_written_file_carries_the_private_key_or_the_deleted_annotations() {
    with_lib(|lib| {
        let original = write_sample();
        let mut session = open(lib, original.clone());
        assert_eq!(ids(&mut session, 0), [0, 1, 2, 4, 5, 6]);
        session.move_annots(0, &[0], (30.0, -40.0)).unwrap();
        session.delete_annots(0, &[1]).unwrap();
        session.delete_annots(0, &[4]).unwrap();
        assert_eq!(ids(&mut session, 0), [0, 5, 6]);

        check_written(lib, &saved(&session), true, "整份保存");
        let incremental = session.save_incremental().unwrap().bytes;
        assert!(incremental.starts_with(&original));
        check_written(lib, &incremental, false, "增量保存");
        check_written(lib, &session.extract_pages(&[0]).unwrap(), true, "提取");
        check_written(
            lib,
            &session.extract_pages_for_print(&[0]).unwrap(),
            true,
            "打印",
        );
        let dir = std::env::temp_dir().join(format!("magpdf-annots-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("copy.pdf");
        session.write_copy(&path).unwrap();
        check_written(lib, &std::fs::read(&path).unwrap(), true, "写副本");
        std::fs::remove_dir_all(&dir).unwrap();

        // 打开着的文档照旧记着
        assert_eq!(ids(&mut session, 0), [0, 5, 6]);
        assert_eq!(mark_of(&mut session, 0, 0).as_deref(), Some("M 30 -40"));
    });
}

#[test]
fn saving_again_after_more_edits_or_an_undo_starts_from_the_session() {
    with_lib(|lib| {
        let sample = Sample::new(vec![square([20, 20, 40, 40], "")]);
        let mut session = open(lib, sample.build());
        session.move_annots(0, &[0], (10.0, 0.0)).unwrap();
        for _ in 0..2 {
            assert_eq!(file_rects(&saved(&session), 0), [[30.0, 20.0, 50.0, 40.0]]);
        }
        session.move_annots(0, &[0], (0.0, 10.0)).unwrap();
        assert_eq!(file_rects(&saved(&session), 0), [[30.0, 30.0, 50.0, 50.0]]);
        session.undo().unwrap();
        session.undo().unwrap();
        let out = saved(&session);
        assert_eq!(file_rects(&out, 0), [[20.0, 20.0, 40.0, 40.0]]);
        assert!(!contains(&out, "MagAnnot"));
        session.delete_annots(0, &[0]).unwrap();
        assert!(file_rects(&saved(&session), 0).is_empty());
        session.undo().unwrap();
        assert_eq!(file_rects(&saved(&session), 0).len(), 1);

        // 增量保存之后接着改、再增量保存
        session.move_annots(0, &[0], (5.0, 5.0)).unwrap();
        let first = session.save_incremental().unwrap();
        session.mark_saved(&first);
        session.move_annots(0, &[0], (5.0, 5.0)).unwrap();
        let second = session.save_incremental().unwrap();
        assert!(second.bytes.starts_with(&first.bytes));
        assert_eq!(file_rects(&second.bytes, 0), [[30.0, 30.0, 50.0, 50.0]]);
    });
}

#[test]
fn incremental_saves_append_only_what_the_annotations_touched() {
    with_lib(|lib| {
        let sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            square([60, 20, 80, 40], ""),
        ]);
        let original = sample.build();
        let mut session = open(lib, original.clone());
        session.move_annots(0, &[0], (5.0, 5.0)).unwrap();
        session.delete_annots(0, &[1]).unwrap();
        let bytes = session.save_incremental().unwrap().bytes;
        assert!(bytes.starts_with(&original));
        let appended = String::from_utf8_lossy(&bytes[original.len()..]).into_owned();
        let written: BTreeSet<u32> = appended
            .split(" 0 obj")
            .filter_map(|head| {
                head.rsplit(|c: char| !c.is_ascii_digit())
                    .next()?
                    .parse()
                    .ok()
            })
            .collect();
        // 只有第 1 页（/Annots 少了一项）和挪过的那个
        assert_eq!(written, BTreeSet::from([3, FIRST as u32]), "{appended}");
    });
}

#[test]
fn annotations_on_deleted_pages_leave_no_key() {
    with_lib(|lib| {
        let mut sample = Sample::new(vec![
            square([20, 20, 40, 40], ""),
            square([60, 20, 80, 40], "/NM (second)"),
        ]);
        sample.annots = Some(obj(0));
        sample.second = obj(1);
        let mut session = open(lib, sample.build());
        session.move_annots(1, &[0], (5.0, 5.0)).unwrap();
        session.delete_pages(&[1]).unwrap();
        let out = saved(&session);
        assert!(!contains(&out, "MagAnnot"));
        assert_eq!(walk_pages(&PdfDocument::load(out).unwrap()).len(), 1);
        let incremental = session.save_incremental().unwrap().bytes;
        let pdf = PdfDocument::load(incremental.to_vec()).unwrap();
        assert!(
            reachable(&pdf)
                .iter()
                .all(|dict| dict.get(b"MagAnnot").is_none())
        );
        assert!(!contains(&session.extract_pages(&[0]).unwrap(), "MagAnnot"));
    });
}

#[test]
fn annotations_on_inserted_pages_are_written_too() {
    with_lib(|lib| {
        let mut session = open(lib, Sample::new(Vec::new()).build());
        let other = Sample::new(vec![square([20, 20, 40, 40], "")]).build();
        session
            .insert_document_pages(1, Arc::new(other), Some(&[0]))
            .unwrap();
        let page = session.pages()[1];
        session.move_annots(page, &[0], (10.0, 10.0)).unwrap();
        let out = saved(&session);
        assert!(!contains(&out, "MagAnnot"));
        assert_eq!(file_rects(&out, 1), [[30.0, 30.0, 50.0, 50.0]]);
    });
}

#[test]
fn encrypted_files_are_written_without_the_key() {
    with_lib(|lib| {
        // 标准安全处理器（40 位 RC4），两个口令都是空的；O、U 按空口令、下面这个 /ID 算好
        let mut sample = Sample::new(vec![
            "<< /Type /Annot /Subtype /Square /Rect [20 20 40 40] >>".to_owned(),
            "<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [60 20 120 40] >>".to_owned(),
            "<< /Filter /Standard /V 1 /R 2 /P -4 \
             /O <2055C756C72E1AD702608E8196ACAD447AD32D17CFF583235F6DD15FED7DAB67> \
             /U <B6271BB74F4FD4BF931172DCDE8682912EDC27B84AD0DC7CB83DC19FB91734D5> >>"
                .to_owned(),
        ]);
        sample.annots = Some(format!("{} {}", obj(0), obj(1)));
        sample.trailer = format!(
            "/Encrypt {} /ID [<000102030405060708090A0B0C0D0E0F> <000102030405060708090A0B0C0D0E0F>]",
            obj(2)
        );
        let mut session = open(lib, sample.build());
        assert_eq!(ids(&mut session, 0), [0, 1]);
        session.move_annots(0, &[0], (10.0, 5.0)).unwrap();
        session.delete_annots(0, &[1]).unwrap();
        // 加密的文档只能整份保存
        assert!(matches!(
            session.save_incremental(),
            Err(crate::save::SaveError::NotIncremental(_))
        ));
        let full = saved(&session);
        assert!(contains(&full, "/Encrypt"));
        assert!(!contains(&full, "MagAnnot"));
        let mut again = open(lib, full);
        let listed = list(&mut again, 0);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].rect, [30.0, 25.0, 50.0, 45.0]);
        assert_eq!(mark_of(&mut again, 0, 0), None);
    });
}

// ---- 快慢指标 ----

/// 2000 个批注的一页：每 10 个里 1 个带外观的方框，别的是没有外观的链接。
fn crowded_sample(squares: i32) -> Vec<u8> {
    let objects = (0..2000)
        .map(|index| {
            let (x, y) = ((index % 40) * 5, (index / 40) * 4);
            if index % squares == 0 {
                square([x, y, x + 4, y + 3], "")
            } else {
                format!(
                    "<< /Type /Annot /Subtype /Link /Rect [{x} {y} {} {}] >>",
                    x + 4,
                    y + 3
                )
            }
        })
        .collect();
    Sample::new(objects).build()
}

/// 一页上有 3000×4000 的图和 10 个没有外观的方框（第一次列出要现做）。
fn picture_sample() -> Vec<u8> {
    let (width, height) = (3000_u32, 4000_u32);
    let pixels: Vec<u8> = (0..height)
        .flat_map(|y| (0..width).flat_map(move |x| [x as u8, y as u8, (x + y) as u8]))
        .collect();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .write_image(&pixels, width, height, ExtendedColorType::Rgb8)
        .unwrap();
    let hex: String = jpeg.iter().map(|byte| format!("{byte:02X}")).collect();
    let mut objects: Vec<String> = (0..10)
        .map(|i| {
            format!(
                "<< /Type /Annot /Subtype /Square /Rect [{} 10 {} 40] /C [1 0 0] >>",
                i * 20,
                i * 20 + 15
            )
        })
        .collect();
    objects.push(stream(
        &format!(
            "/Type /XObject /Subtype /Image /Width {width} /Height {height} \
             /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode]"
        ),
        &format!("{hex}>"),
    ));
    objects.push(stream("", "q 200 0 0 200 0 0 cm /Im Do Q"));
    let mut sample = Sample::new(objects);
    sample.annots = Some((0..10).map(obj).collect::<Vec<_>>().join(" "));
    sample.page = format!(
        "/Resources << /XObject << /Im {} >> >> /Contents {}",
        obj(10),
        obj(11)
    );
    sample.build()
}

/// 任务书 §7 的几个数，手动跑：
/// `cargo test --release -p magpdf-engine annot_timings -- --ignored --nocapture`。
#[test]
#[ignore = "量时间，手动跑"]
fn annot_timings() {
    with_lib(|lib| {
        let crowded = crowded_sample(10);
        let mut session = open(lib, crowded);
        let start = Instant::now();
        let listed = list(&mut session, 0);
        println!(
            "2000 个批注的页第一次列出（含解析页面）：{:?}，列出 {} 个",
            start.elapsed(),
            listed.len()
        );
        for _ in 0..3 {
            let start = Instant::now();
            list(&mut session, 0);
            println!("再列一次：{:?}", start.elapsed());
        }
        let hundred: Vec<u32> = listed.iter().take(100).map(|annot| annot.id).collect();
        let start = Instant::now();
        session.move_annots(0, &hundred, (1.0, 1.0)).unwrap();
        println!("一次挪 100 个：{:?}", start.elapsed());
        let start = Instant::now();
        session.undo().unwrap();
        println!("撤销：{:?}", start.elapsed());
        let start = Instant::now();
        saved(&session);
        println!("整份保存：{:?}", start.elapsed());
        // 画一块瓦片（整页 1000×1000 像素）：带不带批注各要多久
        for (what, squares) in [("200 个方框、1800 个链接", 10), ("2000 个方框", 1)] {
            let mut session = open(lib, crowded_sample(squares));
            let page = session.page(0).unwrap();
            for flags in [RenderFlags::NONE, RenderFlags::ANNOT, RenderFlags::ANNOT] {
                let start = Instant::now();
                page.render(RenderOptions {
                    flags,
                    ..RenderOptions::dpi(360.0)
                })
                .unwrap();
                println!(
                    "{what}，画一遍（批注 {}）：{:?}",
                    flags == RenderFlags::ANNOT,
                    start.elapsed()
                );
            }
        }

        let picture = picture_sample();
        let mut session = open(lib, picture.clone());
        let start = Instant::now();
        assert_eq!(list(&mut session, 0).len(), 10);
        println!(
            "3000×4000 图的页第一次列出（含解析页面）：{:?}",
            start.elapsed()
        );
        let mut session = open(lib, picture);
        session.page(0).unwrap();
        let start = Instant::now();
        list(&mut session, 0);
        println!(
            "页面已经解析过时第一次列出（现做外观）：{:?}",
            start.elapsed()
        );
    });
}
