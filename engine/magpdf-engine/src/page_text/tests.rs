//! `text.page`、`text.rects`：空格和换行、行尾断词、软连字符、读不出的字、基本平面以外的字、内容组和看不见的字、
//! 转过的页、可见区域以外的字、改字以后、参数不合法、常驻着的页不动。

use std::fmt::Write as _;

use magpdf_ipc::messages::{TEXT_RECTS_MAX, TextRange};
use pdfium_sys::{Document, Library, ObjectKind, Rect};

use crate::edit::{EditError, ObjectId, Session};

fn with_lib(f: impl FnOnce(&Library)) {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().unwrap();
    f(&lib);
}

/// Courier 每个字宽 600/1000 em：12 pt 时 7.2 pt。
const SIZE: f32 = 12.0;
const ADVANCE: f32 = 7.2;

/// 几页 595×842 pt 的 PDF，每一页是 `(页面字典里多加的项, 内容流)`。字体 `/F1` 是 Courier；`/F2` 是带 ToUnicode 的
/// Courier：`S` 读成 𠮷（基本平面以外）、`H` 读成软连字符、`P` 读成私用区字符、`Q` 读成零宽空格、`R` 读成 U+FFFD、
/// `K` 读成控制符，别的照常；`/F3` 的 A、B、C 字形名认不出来，没有 Unicode 映射。`/Fm0` 是写着 `IN GROUP` 的内容组
/// （起点在组里的 (2, 4)）。
fn pdf(pages: &[(&str, &str)]) -> Vec<u8> {
    let stream = |dict: &str, data: &str| {
        format!(
            "<< {dict} /Length {} >>\nstream\n{data}\nendstream",
            data.len()
        )
    };
    let odd = [
        (b'S', "𠮷"),
        (b'H', "\u{AD}"),
        (b'P', "\u{E000}"),
        (b'Q', "\u{200B}"),
        (b'R', "\u{FFFD}"),
        (b'K', "\u{7}"),
    ];
    let mut pairs = String::new();
    for (code, text) in odd {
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
        odd.len()
    );
    // 1、2 是目录和页树，3–7 是字体、内容组和 ToUnicode，之后每页两个对象
    let first_page = 8;
    let kids: String = (0..pages.len())
        .map(|i| format!("{} 0 R ", first_page + 2 * i))
        .collect();
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!("<< /Type /Pages /Kids [{kids}] /Count {} >>", pages.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /ToUnicode 7 0 R >>".to_owned(),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /FirstChar 65 /LastChar 67 \
         /Widths [600 600 600] /Encoding << /Type /Encoding /Differences [65 /g001 /g002 /g003] >> >>"
            .to_owned(),
        stream(
            "/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 3 0 R >> >>",
            "BT /F1 12 Tf 2 4 Td (IN GROUP) Tj ET",
        ),
        stream("", &cmap),
    ];
    for (i, (extra, content)) in pages.iter().enumerate() {
        objects.push(format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] {extra} /Contents {} 0 R \
             /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> /XObject << /Fm0 6 0 R >> >> >>",
            first_page + 2 * i + 1
        ));
        objects.push(stream("", content));
    }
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

/// 写一行 Courier 字：`(x, y)` 是基线起点。
fn line(x: f32, y: f32, text: &str) -> String {
    format!("BT /F1 12 Tf {x} {y} Td ({text}) Tj ET\n")
}

fn open(lib: &Library, bytes: Vec<u8>) -> Session<'_> {
    Session::from_document(lib, Document::load_bytes(lib, bytes, None).unwrap())
}

fn session<'lib>(lib: &'lib Library, extra: &str, content: &str) -> Session<'lib> {
    open(lib, pdf(&[(extra, content)]))
}

/// `word` 在 `text` 里第一次出现处的码位范围。
#[track_caller]
fn range_of(text: &str, word: &str) -> TextRange {
    let at = text
        .find(word)
        .unwrap_or_else(|| panic!("{word:?} 不在 {text:?} 里"));
    let from = u32::try_from(text[..at].chars().count()).unwrap();
    let to = from + u32::try_from(word.chars().count()).unwrap();
    TextRange { from, to }
}

/// 第 `page` 页上 `word` 的框。
#[track_caller]
fn boxes(session: &Session<'_>, page: usize, word: &str) -> Vec<Rect> {
    let text = session.page_text(page).unwrap();
    let found = session.text_rects(page, &[range_of(&text, word)]).unwrap();
    assert_eq!(found.len(), 1);
    found.into_iter().next().unwrap()
}

/// `rect` 盖着基线起点在 `(x, y)` 的一行 Courier 字的第 `from` 到第 `to` 列（不含 `to`）。
#[track_caller]
fn assert_columns(rect: Rect, (x, y): (f32, f32), from: usize, to: usize) {
    let left = x + ADVANCE * from as f32;
    let right = x + ADVANCE * to as f32;
    assert!(
        rect.left > left - 0.1 && rect.left < left + ADVANCE / 2.0,
        "左边：{rect:?} 应当从第 {from} 列（{left}）起"
    );
    assert!(
        rect.right < right + 0.1 && rect.right > right - ADVANCE / 2.0,
        "右边：{rect:?} 应当到第 {to} 列（{right}）止"
    );
    assert!(
        rect.bottom > y - SIZE * 0.3 && rect.bottom < y + SIZE * 0.3,
        "下边：{rect:?}，基线 {y}"
    );
    assert!(
        rect.top > y + SIZE * 0.3 && rect.top < y + SIZE,
        "上边：{rect:?}，基线 {y}"
    );
}

#[test]
fn words_are_separated_by_one_space_and_lines_by_one_newline() {
    with_lib(|lib| {
        let content = [
            line(60.0, 700.0, "SHIPPER"),
            line(200.0, 700.0, "CONSIGNEE"),
            line(60.0, 680.0, "NOTIFY    PARTY"),
            "BT /F1 12 Tf 60 660 Td [(A) -800 (B) -800 (C)] TJ ET\n".to_owned(),
            line(60.0, 640.0, "   "),
            line(60.0, 620.0, "LAST"),
        ]
        .concat();
        let session = session(lib, "", &content);
        let text = session.page_text(0).unwrap();
        assert_eq!(text, "SHIPPER CONSIGNEE\nNOTIFY PARTY\nA B C\nLAST");

        // 只有补出来的空格、换行的段没有框
        let blank = [range_of(&text, " "), range_of(&text, "\n")];
        assert_eq!(
            session.text_rects(0, &blank).unwrap(),
            [Vec::<Rect>::new(), Vec::new()]
        );
        // 内容流里的几个空格收成一个，框照原来的位置
        assert_columns(boxes(&session, 0, "PARTY")[0], (60.0, 680.0), 10, 15);
        // 跨两行给两个框，一行一个
        let across = boxes(&session, 0, "CONSIGNEE\nNOTIFY");
        assert_eq!(across.len(), 2, "{across:?}");
        assert_columns(across[0], (200.0, 700.0), 0, 9);
        assert_columns(across[1], (60.0, 680.0), 0, 6);
        // 一行里换了文字对象另起一个框
        let two = boxes(&session, 0, "PPER CONS");
        assert_eq!(two.len(), 2, "{two:?}");
        assert_columns(two[0], (60.0, 700.0), 3, 7);
        assert_columns(two[1], (200.0, 700.0), 0, 4);
        // 几段一起问，和段一一对应
        let several = session
            .text_rects(0, &[range_of(&text, "LAST"), range_of(&text, "SHIP")])
            .unwrap();
        assert_eq!(several.len(), 2);
        assert_columns(several[0][0], (60.0, 620.0), 0, 4);
        assert_columns(several[1][0], (60.0, 700.0), 0, 4);
    });
}

#[test]
fn a_hyphenated_line_end_is_a_soft_hyphen() {
    with_lib(|lib| {
        let content = [
            line(60.0, 700.0, "This is a ship-"),
            line(60.0, 686.0, "ment of goods"),
        ]
        .concat();
        let session = session(lib, "", &content);
        assert_eq!(
            session.page_text(0).unwrap(),
            "This is a ship\u{AD}\nment of goods"
        );
        let split = boxes(&session, 0, "ship\u{AD}\nment");
        assert_eq!(split.len(), 2, "{split:?}");
        assert_columns(split[0], (60.0, 700.0), 10, 15);
        assert_columns(split[1], (60.0, 686.0), 0, 4);
    });
}

#[test]
fn a_soft_hyphen_in_the_file_reads_as_a_hyphen_unless_the_line_breaks_there() {
    with_lib(|lib| {
        let content = [
            "BT /F2 12 Tf 60 700 Td (aHb) Tj ET\n".to_owned(),
            "BT /F2 12 Tf 60 680 Td (cdH) Tj ET\n".to_owned(),
            line(60.0, 666.0, "ef"),
        ]
        .concat();
        let session = session(lib, "", &content);
        // 行中间的软连字符画的是连字符；在行尾的 PDFium 判成断词
        assert_eq!(session.page_text(0).unwrap(), "a-b\ncd\u{AD}\nef");
        assert_columns(boxes(&session, 0, "a-b")[0], (60.0, 700.0), 0, 3);
    });
}

#[test]
fn unreadable_characters_are_left_out_and_the_boxes_after_them_stay_right() {
    with_lib(|lib| {
        let content = [
            // 中间的 ABC 没有 Unicode 映射
            "BT /F1 12 Tf 60 700 Td (XY) Tj /F3 12 Tf (ABC) Tj /F1 12 Tf (ZW) Tj ET\n".to_owned(),
            // 私用区、零宽字符、U+FFFD、控制符
            "BT /F2 12 Tf 60 680 Td (aPQRKb) Tj ET\n".to_owned(),
        ]
        .concat();
        let session = session(lib, "", &content);
        assert_eq!(session.page_text(0).unwrap(), "XYZW\nab");
        assert_columns(boxes(&session, 0, "ZW")[0], (60.0, 700.0), 5, 7);
        assert_columns(boxes(&session, 0, "b")[0], (60.0, 680.0), 5, 6);
    });
}

#[test]
fn a_character_beyond_the_basic_plane_is_one_code_point() {
    with_lib(|lib| {
        let session = session(lib, "", "BT /F2 12 Tf 60 700 Td (ABSCD) Tj ET\n");
        let text = session.page_text(0).unwrap();
        assert_eq!(text, "AB𠮷CD");
        assert_eq!(text.chars().count(), 5);
        let found = session
            .text_rects(
                0,
                &[
                    TextRange { from: 2, to: 3 },
                    TextRange { from: 3, to: 5 },
                    TextRange { from: 1, to: 4 },
                ],
            )
            .unwrap();
        assert_columns(found[0][0], (60.0, 700.0), 2, 3);
        assert_columns(found[1][0], (60.0, 700.0), 3, 5);
        assert_columns(found[2][0], (60.0, 700.0), 1, 4);
    });
}

#[test]
fn text_in_content_groups_and_invisible_text_is_read() {
    with_lib(|lib| {
        let content = [
            line(60.0, 720.0, "KEEP"),
            "/MagPDF << /Role (OCRText) >> BDC BT 3 Tr /F1 12 Tf 60 700 Td (SCANNED) Tj 0 Tr ET EMC\n"
                .to_owned(),
            "BT 3 Tr /F1 12 Tf 60 680 Td (INVISIBLE) Tj 0 Tr ET\n".to_owned(),
            "q 1 0 0 1 60 600 cm /Fm0 Do Q\n".to_owned(),
        ]
        .concat();
        let session = session(lib, "", &content);
        assert_eq!(
            session.page_text(0).unwrap(),
            "KEEP\nSCANNED\nINVISIBLE\nIN GROUP"
        );
        assert_columns(boxes(&session, 0, "INVISIBLE")[0], (60.0, 680.0), 0, 9);
        assert_columns(boxes(&session, 0, "SCANNED")[0], (60.0, 700.0), 0, 7);
        // 组里的字，框在页面坐标里
        assert_columns(boxes(&session, 0, "GROUP")[0], (62.0, 604.0), 3, 8);
    });
}

#[test]
fn boxes_on_a_turned_page_are_in_page_space() {
    with_lib(|lib| {
        for rotate in ["/Rotate 90", "/Rotate 180", "/Rotate 270"] {
            let session = session(lib, rotate, &line(60.0, 700.0, "ROTATED"));
            assert_eq!(session.page_text(0).unwrap(), "ROTATED", "{rotate}");
            let found = boxes(&session, 0, "ROTATED");
            assert_eq!(found.len(), 1, "{rotate}");
            assert_columns(found[0], (60.0, 700.0), 0, 7);
        }
        // 页面转 90°、字沿用户空间往上写（看上去是正的）：框是竖着的
        let session = session(
            lib,
            "/Rotate 90",
            "BT /F1 12 Tf 0 1 -1 0 300 100 Tm (UPRIGHT) Tj ET\n",
        );
        let found = boxes(&session, 0, "UPRIGHT");
        assert_eq!(found.len(), 1);
        let rect = found[0];
        assert!(
            rect.left > 300.0 - SIZE && rect.right < 300.0 + 0.3 * SIZE,
            "{rect:?}"
        );
        assert!(
            rect.bottom > 99.9 && rect.top < 100.0 + ADVANCE * 7.0 + 0.1,
            "{rect:?}"
        );
        assert!(rect.height() > 5.0 * rect.width(), "{rect:?}");
    });
}

#[test]
fn text_outside_the_visible_area_is_left_out() {
    with_lib(|lib| {
        let content = [
            line(60.0, 700.0, "INSIDE"),
            line(300.0, 700.0, "OUTSIDE"),
            line(60.0, 100.0, "BELOW"),
        ]
        .concat();
        // 裁过的页：框外的字看不见，也指不出位置
        let cropped = session(lib, "/CropBox [0 200 200 842]", &content);
        assert_eq!(cropped.page_text(0).unwrap(), "INSIDE");
        assert_columns(boxes(&cropped, 0, "INSIDE")[0], (60.0, 700.0), 0, 6);
        // 跨过框外的字的一段（两列标签裁出左边一列时，读的先后是一行左右两边、再下一行）：框外的字不给框
        let two_columns = [content.as_str(), &line(60.0, 680.0, "NEXT")].concat();
        let cropped = session(lib, "/CropBox [0 200 200 842]", &two_columns);
        assert_eq!(cropped.page_text(0).unwrap(), "INSIDE\nNEXT");
        let across = boxes(&cropped, 0, "INSIDE\nNEXT");
        assert_eq!(across.len(), 2, "{across:?}");
        assert_columns(across[0], (60.0, 700.0), 0, 6);
        assert_columns(across[1], (60.0, 680.0), 0, 4);

        // 用裁剪命令裁掉一样，撤销以后都回来
        let mut session = session(lib, "", &content);
        assert_eq!(session.page_text(0).unwrap(), "INSIDE OUTSIDE\nBELOW");
        let rect = Rect {
            left: 0.0,
            bottom: 200.0,
            right: 200.0,
            top: 842.0,
        };
        session.crop_pages(&[0], Some(rect)).unwrap();
        assert_eq!(session.page_text(0).unwrap(), "INSIDE");
        session.undo().unwrap();
        assert_eq!(session.page_text(0).unwrap(), "INSIDE OUTSIDE\nBELOW");
    });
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
fn the_text_follows_edits() {
    with_lib(|lib| {
        let content = [line(60.0, 700.0, "SHIPPER"), line(60.0, 680.0, "B/L")].concat();
        let mut session = session(lib, "", &content);
        let ids = text_ids(&mut session);
        assert_eq!(session.page_text(0).unwrap(), "SHIPPER\nB/L");
        session.set_text(ids[0], "CONSIGNOR").unwrap();
        assert_eq!(session.page_text(0).unwrap(), "CONSIGNOR\nB/L");
        assert_columns(boxes(&session, 0, "CONSIGNOR")[0], (60.0, 700.0), 0, 9);
        session.undo().unwrap();
        assert_eq!(session.page_text(0).unwrap(), "SHIPPER\nB/L");
        session.delete(&[ids[0]]).unwrap();
        assert_eq!(session.page_text(0).unwrap(), "B/L");
        session.undo().unwrap();
        assert_eq!(session.page_text(0).unwrap(), "SHIPPER\nB/L");
    });
}

#[test]
fn a_page_without_text_is_empty() {
    with_lib(|lib| {
        let session = session(lib, "", "0 0 0 rg 10 10 50 50 re f\n");
        assert_eq!(session.page_text(0).unwrap(), "");
        assert_eq!(session.text_rects(0, &[]).unwrap(), Vec::<Vec<Rect>>::new());
    });
}

#[test]
fn bad_ranges_are_refused() {
    with_lib(|lib| {
        let session = session(lib, "", &line(60.0, 700.0, "ABC"));
        let refused = |ranges: &[TextRange]| match session.text_rects(0, ranges) {
            Err(EditError::Argument(message)) => message,
            other => panic!("{ranges:?}：{other:?}"),
        };
        let range = |from, to| TextRange { from, to };
        for ranges in [
            vec![range(1, 1)],
            vec![range(2, 1)],
            vec![range(0, 4)],
            vec![range(3, 4)],
            vec![range(0, 1), range(0, u32::MAX)],
        ] {
            refused(&ranges);
        }
        let too_many = vec![range(0, 1); TEXT_RECTS_MAX as usize + 1];
        assert!(refused(&too_many).contains("1000"));
        // 正好到末尾、正好这么多段都可以
        assert_eq!(session.text_rects(0, &[range(2, 3)]).unwrap().len(), 1);
        let most = vec![range(0, 3); TEXT_RECTS_MAX as usize];
        assert_eq!(
            session.text_rects(0, &most).unwrap().len(),
            TEXT_RECTS_MAX as usize
        );
    });
}

#[test]
fn reading_every_page_leaves_the_open_pages_alone() {
    with_lib(|lib| {
        let contents: Vec<String> = (0..20)
            .map(|i| line(60.0, 700.0, &format!("PAGE {i}")))
            .collect();
        let pages: Vec<(&str, &str)> = contents.iter().map(|c| ("", c.as_str())).collect();
        let mut session = open(lib, pdf(&pages));
        // 画过几页（和界面一样），常驻的满了，最早画的那一页丢掉
        for index in [3, 4, 5, 6, 7, 8, 9, 10, 15, 16] {
            session.page(index).unwrap();
        }
        let before = session.document().kept_pages();
        assert_eq!(before, [4, 5, 6, 7, 8, 9, 10, 15, 16]);
        for page in 0..20 {
            let text = session.page_text(page).unwrap();
            assert_eq!(text, format!("PAGE {page}"));
            let end = u32::try_from(text.len()).unwrap();
            session
                .text_rects(page, &[TextRange { from: 0, to: end }])
                .unwrap();
        }
        assert_eq!(session.document().kept_pages(), before);
    });
}
