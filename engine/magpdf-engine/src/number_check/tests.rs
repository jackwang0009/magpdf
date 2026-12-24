//! `text.checkNumbers` 读页面的那一半：跨几个文字对象、隔着几格、转过的页、竖着的字、裁掉的部分、看不见的字、
//! 组件里的字。认号码的规则一条一条在 `magpdf_components::number_scan` 的测试里。

use magpdf_ipc::messages::{NumberKind, WrongNumber};
use pdfium_sys::{Document, Library};

use super::check_numbers;
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::Session;

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

/// 一页 595×842 pt，字体 `/F1` 是 Helvetica，`/Fm0` 是写着 `CSQU3054380` 的内容组。`page` 是页面字典里多加的项。
fn pdf(content: &str, page: &str) -> Vec<u8> {
    let stream = |dict: &str, data: &str| {
        format!(
            "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
            data.len()
        )
    };
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] {page} /Contents 4 0 R \
             /Resources << /Font << /F1 5 0 R >> /XObject << /Fm0 6 0 R >> >> >>"
        ),
        stream("", content),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 5 0 R >> >>",
            "BT /F1 12 Tf 2 4 Td (CSQU3054380) Tj ET",
        ),
    ];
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

/// 写一行字：`at` 是基线起点。
fn line(at: (f32, f32), text: &str) -> String {
    format!("BT /F1 12 Tf {} {} Td ({text}) Tj ET\n", at.0, at.1)
}

fn session<'lib>(lib: &'lib Library, content: &str, page: &str) -> Session<'lib> {
    let doc = Document::load_bytes(lib, pdf(content, page), None).unwrap();
    Session::from_document(lib, doc)
}

fn check(session: &Session<'_>, skip: &[usize]) -> Vec<WrongNumber> {
    let page = session.document().load_page(0).unwrap();
    check_numbers(&page, skip).unwrap()
}

fn texts(found: &[WrongNumber]) -> Vec<&str> {
    found.iter().map(|w| w.text.as_str()).collect()
}

fn found(lib: &Library, content: &str) -> Vec<String> {
    let session = session(lib, content, "");
    check(&session, &[]).into_iter().map(|w| w.text).collect()
}

/// 框的 `[左, 上, 右, 下]`。
fn bounds(w: &WrongNumber) -> [f32; 4] {
    let xs = w.quad.map(|p| p[0]);
    let ys = w.quad.map(|p| p[1]);
    let low = |v: [f32; 4]| v.into_iter().fold(f32::INFINITY, f32::min);
    let high = |v: [f32; 4]| v.into_iter().fold(f32::NEG_INFINITY, f32::max);
    [low(xs), low(ys), high(xs), high(ys)]
}

fn close(a: f32, b: f32, what: &str) {
    assert!((a - b).abs() < 1.5, "{what}: {a} 和 {b} 差得多");
}

#[test]
fn the_box_covers_the_number_in_display_coordinates() {
    with_lib(|lib| {
        let session = session(lib, &line((60.0, 780.0), "CNTR NO: CSQU3054380"), "");
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["CSQU3054380"]);
        let found = &wrong[0];
        assert_eq!(found.kind, NumberKind::Container);
        assert_eq!(found.corrected, "CSQU3054383");
        // "CNTR NO: " 在 12 pt 的 Helvetica 里宽 61.33，号码宽 81.37
        let [left, top, right, bottom] = bounds(found);
        close(left, 121.33, "左");
        close(right, 202.70, "右");
        close(top, 842.0 - 780.0 - 9.6, "上");
        close(bottom, 842.0 - 780.0 + 2.4, "下");
        // 左上、右上、右下、左下
        assert!(found.quad[0][0] < found.quad[1][0] && found.quad[0][1] < found.quad[3][1]);
    });
}

#[test]
fn a_number_split_over_three_text_objects_is_one_number() {
    with_lib(|lib| {
        let content = [
            line((60.0, 700.0), "CSQU"),
            line((94.67, 700.0), " 305438"),
            line((138.04, 700.0), " 0"),
        ]
        .concat();
        assert_eq!(found(lib, &content), ["CSQU 305438 0"]);
    });
}

#[test]
fn the_label_in_another_cell_of_the_row_counts_but_not_one_on_another_line() {
    with_lib(|lib| {
        let content = [
            line((60.0, 700.0), "MAWB NO."),
            line((300.0, 700.0), "99912345670"),
            line((60.0, 680.0), "MAWB NO."),
            line((300.0, 660.0), "99912345670"),
            line((60.0, 640.0), "TEL"),
            line((300.0, 640.0), "999-12345670"),
            line((60.0, 620.0), "999-12345670"),
        ]
        .concat();
        let session = session(lib, &content, "");
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["99912345670", "999-12345670"]);
        assert!(wrong.iter().all(|w| w.kind == NumberKind::Awb));
    });
}

#[test]
fn numbers_are_listed_from_top_to_bottom() {
    with_lib(|lib| {
        let content = [
            line((300.0, 100.0), "CSQU3054381"),
            line((60.0, 500.0), "CSQU3054382"),
            line((200.0, 800.0), "CSQU3054384"),
            line((60.0, 800.0), "CSQU3054385"),
        ]
        .concat();
        assert_eq!(
            found(lib, &content),
            ["CSQU3054385", "CSQU3054384", "CSQU3054382", "CSQU3054381"]
        );
    });
}

#[test]
fn a_turned_page_and_vertical_text_are_read() {
    with_lib(|lib| {
        let session = session(lib, &line((60.0, 700.0), "CSQU3054380"), "/Rotate 90");
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["CSQU3054380"]);
        let [left, top, right, bottom] = bounds(&wrong[0]);
        // 页面顺时针转 90°：字从上往下读，在页面右上部分
        assert!(
            bottom - top > 70.0 && right - left < 15.0,
            "{:?}",
            wrong[0].quad
        );
        close(left, 700.0 - 2.4, "左");
        close(top, 60.0, "上");

        let session = self::session(
            lib,
            "BT /F1 12 Tf 0 1 -1 0 300 100 Tm (AWB 999-12345670) Tj ET",
            "",
        );
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["999-12345670"]);
        let [left, _, right, bottom] = bounds(&wrong[0]);
        assert!(right - left < 15.0, "{:?}", wrong[0].quad);
        close(right, 300.0 + 2.4, "右");
        // 号码在 "AWB "（29.34 pt）之后，从下往上
        close(bottom, 842.0 - 100.0 - 29.34, "下");
    });
}

#[test]
fn text_cut_off_by_the_crop_box_is_not_checked() {
    with_lib(|lib| {
        let content = [
            line((60.0, 780.0), "CSQU3054380"),
            line((60.0, 200.0), "CSQU3054381"),
        ]
        .concat();
        let session = session(lib, &content, "/CropBox [0 400 595 842]");
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["CSQU3054380"]);
        // 显示坐标从可见页面的左上角算
        close(bounds(&wrong[0])[1], 842.0 - 780.0 - 9.6, "上");
    });
}

#[test]
fn text_that_cannot_be_seen_is_not_checked() {
    with_lib(|lib| {
        let number = line((60.0, 700.0), "CSQU3054380");
        assert_eq!(found(lib, &number).len(), 1);
        for (what, content) in [
            ("识别文字层那样的不可见字", format!("3 Tr {number}")),
            ("白字", format!("1 1 1 rg {number}")),
            ("白块盖住", format!("{number} 1 1 1 rg 50 690 200 30 re f")),
            ("黑块涂掉", format!("{number} 0 0 0 rg 50 690 200 30 re f")),
        ] {
            assert_eq!(found(lib, &content), Vec::<String>::new(), "{what}");
        }
        // 黑底白字照查
        let inverted = format!("0 0 0 rg 50 690 200 30 re f 1 1 1 rg {number}");
        assert_eq!(found(lib, &inverted).len(), 1);
        // 浅灰字看得见
        assert_eq!(found(lib, &format!("0.75 g {number}")).len(), 1);
    });
}

#[test]
fn text_drawn_twice_for_bold_is_read_once() {
    with_lib(|lib| {
        let content = [
            line((60.0, 700.0), "CSQU3054380"),
            line((60.3, 700.0), "CSQU3054380"),
        ]
        .concat();
        assert_eq!(found(lib, &content), ["CSQU3054380"]);
    });
}

#[test]
fn text_in_a_content_group_counts_but_not_in_a_component_or_a_hidden_object() {
    with_lib(|lib| {
        assert_eq!(found(lib, "q 1 0 0 1 60 700 cm /Fm0 Do Q"), ["CSQU3054380"]);
        let marked = "/MagComponent << /type (text) /content (CSQU3054380) /size (12) >> BDC \
                      q 1 0 0 1 60 700 cm /Fm0 Do Q EMC";
        assert_eq!(found(lib, marked), Vec::<String>::new());

        let session = session(lib, &line((60.0, 700.0), "CSQU3054380"), "");
        assert_eq!(check(&session, &[0]), []);
    });
}

#[test]
fn our_own_components_are_skipped_until_their_mark_is_gone() {
    with_lib(|lib| {
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(595.0, 842.0).unwrap();
        for (i, content) in ["CSQU3054380", "空运单号：99912345670"].iter().enumerate() {
            let spec = ComponentSpec {
                kind: ComponentKind::Text,
                content: (*content).to_owned(),
                size: ComponentKind::Text.default_size(),
                ec_level: None,
                color: None,
                border: None,
                date_format: None,
                checkbox: None,
                extra: Default::default(),
            };
            session
                .place_component(0, &spec, (60.0, 700.0 - 40.0 * i as f32))
                .unwrap();
        }
        assert_eq!(check(&session, &[]), []);
        // 去掉组件标记，成了页面上的普通文字
        let page = session.document().load_page(0).unwrap();
        for z in 0..page.object_count() {
            page.object(z).unwrap().clear_marks().unwrap();
        }
        page.generate_content().unwrap();
        let wrong = check(&session, &[]);
        assert_eq!(texts(&wrong), ["CSQU3054380", "99912345670"]);
    });
}

#[test]
fn pages_without_enough_digits_are_not_read() {
    with_lib(|lib| {
        assert_eq!(
            found(lib, &line((60.0, 700.0), "CSQU 30543")),
            Vec::<String>::new()
        );
        assert_eq!(found(lib, ""), Vec::<String>::new());
    });
}
