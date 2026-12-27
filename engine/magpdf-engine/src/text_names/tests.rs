//! `text.names` 读名字：中英文、TJ 调的字距、超长截断、换行、转过的页和竖着的字、不给名字的几种、改字以后。

use std::fmt::Write as _;

use pdfium_sys::{Document, Library, ObjectKind};

use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{ObjectId, Session};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

/// 一页 595×842 pt，内容流是 `content`，`page` 是页面字典里多加的项。字体 `/F1` 是 Helvetica；`/F2` 是把 `unicode`
/// 里的单字节编码映到别的字的 Helvetica（ToUnicode，别的编码照常）；`/F3` 的字形名认不出来，没有 Unicode 映射。
/// `/Fm0` 是写着 `IN GROUP` 的内容组。
fn pdf(content: &str, page: &str, unicode: &[(u8, &str)]) -> Vec<u8> {
    let stream = |dict: &str, data: &str| {
        format!(
            "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
            data.len()
        )
    };
    let mut pairs = String::new();
    for (code, text) in unicode {
        let utf16: String = text
            .encode_utf16()
            .map(|unit| format!("{unit:04X}"))
            .collect();
        writeln!(pairs, "<{code:02X}> <{utf16}>").unwrap();
    }
    let cmap = format!(
        "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n\
         /CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n\
         1 begincodespacerange\n<00> <FF>\nendcodespacerange\n\
         {} beginbfchar\n{pairs}endbfchar\nendcmap\n\
         CMapName currentdict /CMap defineresource pop\nend\nend\n",
        unicode.len()
    );
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] {page} /Contents 4 0 R \
             /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> /XObject << /Fm0 8 0 R >> >> >>"
        ),
        stream("", content),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 9 0 R >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica \
         /Encoding << /Type /Encoding /Differences [65 /g001 /g002 /g003] >> >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 5 0 R >> >>",
            "BT /F1 12 Tf 2 4 Td (IN GROUP) Tj ET",
        ),
        stream("", &cmap),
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

fn session<'lib>(
    lib: &'lib Library,
    content: &str,
    page: &str,
    unicode: &[(u8, &str)],
) -> Session<'lib> {
    let doc = Document::load_bytes(lib, pdf(content, page, unicode), None).unwrap();
    Session::from_document(lib, doc)
}

fn names(session: &mut Session<'_>) -> Vec<String> {
    session
        .text_names(0)
        .unwrap()
        .into_iter()
        .map(|(_, name)| name)
        .collect()
}

fn read(lib: &Library, content: &str) -> Vec<String> {
    names(&mut session(lib, content, "", &[]))
}

fn text_ids(session: &mut Session<'_>) -> Vec<ObjectId> {
    session
        .objects(0)
        .unwrap()
        .into_iter()
        .filter(|object| object.kind == ObjectKind::Text)
        .map(|object| object.id)
        .collect()
}

#[test]
fn chinese_and_latin_are_named_in_order_with_the_ids_of_the_object_list() {
    with_lib(|lib| {
        let content = [
            line((60.0, 700.0), "SHIPPER"),
            // F2：a→提，b→单，c→号
            "BT /F2 12 Tf 60 680 Td (abc NO. 1) Tj ET\n".to_owned(),
            line((60.0, 660.0), "B/L"),
        ]
        .concat();
        let mut session = session(
            lib,
            &content,
            "",
            &[(b'a', "提"), (b'b', "单"), (b'c', "号")],
        );
        let found = session.text_names(0).unwrap();
        assert_eq!(
            found.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            text_ids(&mut session)
        );
        assert_eq!(names(&mut session), ["SHIPPER", "提单号 NO. 1", "B/L"]);
    });
}

#[test]
fn spaces_from_kerning_count_inside_an_object_and_runs_of_blanks_become_one() {
    with_lib(|lib| {
        for (content, expected) in [
            ("[(AB) -600 (CD)] TJ", "AB CD"),
            ("[(AB) -20 (CD)] TJ", "ABCD"),
            ("[(AB) 600 (CD)] TJ", "ABCD"),
            ("(AB    CD) Tj", "AB CD"),
            ("[( ) -600 (X  )] TJ", "X"),
            ("[(   X) -900 ( )] TJ", "X"),
        ] {
            let content = format!("BT /F1 12 Tf 60 700 Td {content} ET");
            assert_eq!(read(lib, &content), [expected], "{content}");
        }
        // 两个对象之间 PDFium 补的空格、换行不算进哪一个
        let content = [
            line((60.0, 700.0), "AB"),
            line((100.0, 700.0), "CD"),
            line((60.0, 680.0), "EF"),
        ]
        .concat();
        assert_eq!(read(lib, &content), ["AB", "CD", "EF"]);
    });
}

#[test]
fn long_names_are_cut_at_forty_code_points_without_splitting_a_pair() {
    with_lib(|lib| {
        let a = |n: usize| "A".repeat(n);
        // F2：S→𠮷（UTF-16 是两个编码单元）
        let unicode = [(b'S', "𠮷")];
        for (text, expected) in [
            (a(60), a(40)),
            (format!("{}S{}", a(39), a(3)), format!("{}𠮷", a(39))),
            (format!("{}S", a(40)), a(40)),
            (format!("{} BB", a(38)), format!("{} B", a(38))),
            // 放不下“空格加一个字”时不留末尾的空格
            (format!("{} B", a(39)), a(39)),
        ] {
            let content = format!("BT /F2 6 Tf 20 700 Td ({text}) Tj ET");
            let mut session = session(lib, &content, "", &unicode);
            assert_eq!(names(&mut session), [expected], "{text}");
        }
    });
}

#[test]
fn only_the_first_line_is_kept() {
    with_lib(|lib| {
        // F2：N→换行
        let mut session = session(
            lib,
            "BT /F2 12 Tf 60 700 Td (ABNCD) Tj ET",
            "",
            &[(b'N', "\n")],
        );
        assert_eq!(names(&mut session), ["AB"]);
    });
}

#[test]
fn a_turned_page_and_turned_text_are_read() {
    with_lib(|lib| {
        let content = [
            line((60.0, 700.0), "ACROSS"),
            "BT /F1 12 Tf 0 1 -1 0 300 100 Tm (UP THE PAGE) Tj ET\n".to_owned(),
            "BT /F1 12 Tf -1 0 0 -1 500 400 Tm [(UP) -600 (SIDE)] TJ ET\n".to_owned(),
        ]
        .concat();
        for page in ["", "/Rotate 90", "/Rotate 270"] {
            let mut session = session(lib, &content, page, &[]);
            assert_eq!(
                names(&mut session),
                ["ACROSS", "UP THE PAGE", "UP SIDE"],
                "{page}"
            );
        }
    });
}

#[test]
fn components_the_ocr_layer_content_groups_and_unreadable_text_have_no_name() {
    with_lib(|lib| {
        let content = [
            format!(
                "/MagComponent << /type (text) /content (CS) /size (12) >> BDC {}EMC\n",
                line((60.0, 720.0), "COMPONENT")
            ),
            "/MagPDF << /Role (OCRText) >> BDC BT 3 Tr /F1 12 Tf 60 700 Td (OCR) Tj 0 Tr ET EMC\n"
                .to_owned(),
            "q 1 0 0 1 60 600 cm /Fm0 Do Q\n".to_owned(),
            line((60.0, 680.0), "KEEP"),
            "BT 3 Tr /F1 12 Tf 60 660 Td (INVISIBLE) Tj 0 Tr ET\n".to_owned(),
            line((60.0, 640.0), "    "),
            "BT /F3 12 Tf 60 620 Td (ABC) Tj ET\n".to_owned(),
            // F2：P→私用区，R→U+FFFD
            "BT /F2 12 Tf 60 580 Td (PPR) Tj ET\n".to_owned(),
            "BT /F2 12 Tf 60 560 Td (PXR) Tj ET\n".to_owned(),
        ]
        .concat();
        let mut session = session(lib, &content, "", &[(b'P', "\u{E000}"), (b'R', "\u{FFFD}")]);
        assert_eq!(names(&mut session), ["KEEP", "INVISIBLE", "X"]);
    });
}

#[test]
fn placed_components_are_left_out() {
    with_lib(|lib| {
        let mut session = Session::create(lib).unwrap();
        session.add_blank_page(595.0, 842.0).unwrap();
        for (i, kind) in [ComponentKind::Text, ComponentKind::Code128]
            .into_iter()
            .enumerate()
        {
            let spec = ComponentSpec {
                kind,
                content: "SMPU1234567".to_owned(),
                size: kind.default_size(),
                ec_level: None,
                color: None,
                border: None,
                date_format: None,
                checkbox: None,
                extra: Default::default(),
            };
            session
                .place_component(0, &spec, (60.0, 700.0 - 100.0 * i as f32))
                .unwrap();
        }
        assert_eq!(names(&mut session), Vec::<String>::new());
    });
}

#[test]
fn the_name_follows_the_text_when_it_is_changed_and_undone() {
    with_lib(|lib| {
        let content = [line((60.0, 700.0), "SHIPPER"), line((60.0, 680.0), "B/L")].concat();
        let mut session = session(lib, &content, "", &[]);
        let ids = text_ids(&mut session);
        session.set_text(ids[0], "CONSIGNOR").unwrap();
        assert_eq!(
            session.text_names(0).unwrap(),
            [(ids[0], "CONSIGNOR".to_owned()), (ids[1], "B/L".to_owned())]
        );
        session.undo().unwrap();
        assert_eq!(names(&mut session), ["SHIPPER", "B/L"]);
        session.delete(&[ids[0]]).unwrap();
        assert_eq!(names(&mut session), ["B/L"]);
    });
}

#[test]
fn text_drawn_twice_for_bold_is_named_once() {
    with_lib(|lib| {
        // PDFium 把叠着画两遍的字只读一份：另一个对象没有名字，界面照原来的名字写
        let content = [line((60.0, 700.0), "BOLD"), line((60.3, 700.0), "BOLD")].concat();
        let mut session = session(lib, &content, "", &[]);
        assert_eq!(names(&mut session), ["BOLD"]);
    });
}
