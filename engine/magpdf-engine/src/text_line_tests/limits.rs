//! 不能跟着一起改的对象：Type3 字体、没有 Unicode 映射、看不见的文字、文本组件。范围缩到点的对象左右连着的、能改的那些；
//! 点的对象自己不能改时，说原因，什么都不动。

use super::support::*;
use crate::edit::EditError;

/// 一行三个对象：`Hello`（Courier）、一个 Type3 字体的字、`Foo`（Courier）。
fn type3_in_the_middle() -> Vec<u8> {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
                  BT /F2 10 Tf 1 0 0 1 56 50 Tm (a) Tj ET \
                  BT /F1 10 Tf 1 0 0 1 72 50 Tm (Foo) Tj ET";
    let glyph = "1000 0 d0 0 0 500 500 re f";
    minimal_pdf(&[
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>"
            .to_vec(),
        format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()).into_bytes(),
        COURIER.as_bytes().to_vec(),
        b"<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 7 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>".to_vec(),
        format!("<< /Length {} >>\nstream\n{glyph}\nendstream", glyph.len()).into_bytes(),
    ])
}

/// Type3 的字：读行时范围缩到它左右连着的能改的对象；点它自己，说原因。这一页重新生成内容流会让 Type3 的对象变样，
/// 页先被拦下（同 `edit.setText` 一直以来的做法），所以改不了，只能读。
#[test]
fn a_type3_object_cuts_the_line_and_blocks_the_page() {
    with_pdf(type3_in_the_middle(), |_, session| {
        let ids = text_ids(session);
        let [hello, glyph, foo] = [ids[0], ids[1], ids[2]];
        let left = line(session, hello);
        assert_eq!(
            (left.ids.as_slice(), left.text.as_str()),
            (&[hello][..], "Hello")
        );
        assert_eq!(left.blocked, None);
        let right = line(session, foo);
        assert_eq!(
            (right.ids.as_slice(), right.text.as_str()),
            (&[foo][..], "Foo")
        );
        let middle = line(session, glyph);
        assert!(
            middle
                .blocked
                .as_deref()
                .is_some_and(|r| r.contains("Type3")),
            "{middle:?}"
        );
        assert_eq!(middle.ids, [glyph]);
        let version = session.version();
        for id in [hello, glyph, foo] {
            let error = session
                .set_text_scoped(id, "Bye", crate::edit::TextScope::Line)
                .unwrap_err();
            assert!(
                matches!(
                    error,
                    EditError::PageNotEditable { page: 0, .. } | EditError::Text(_)
                ),
                "{error:?}"
            );
        }
        assert_eq!(session.version(), version);
    });
}

/// 没有 Unicode 映射的对象（Type0、Identity-H、没有 ToUnicode）：点它自己不能改；挨着它的对象范围到它为止。
#[test]
fn an_object_without_a_unicode_map_blocks_only_itself() {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
                  BT /F2 10 Tf 1 0 0 1 56 50 Tm <00410042> Tj ET \
                  BT /F1 10 Tf 1 0 0 1 80 50 Tm (Foo) Tj ET";
    let pdf = minimal_pdf(&[
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>"
            .to_vec(),
        format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()).into_bytes(),
        COURIER.as_bytes().to_vec(),
        b"<< /Type /Font /Subtype /Type0 /BaseFont /Arial /Encoding /Identity-H /DescendantFonts [7 0 R] >>".to_vec(),
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Arial /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>".to_vec(),
    ]);
    with_pdf(pdf, |_, session| {
        let ids = text_ids(session);
        let [hello, odd, foo] = [ids[0], ids[1], ids[2]];
        assert_eq!(line(session, hello).ids, [hello]);
        assert_eq!(line(session, foo).ids, [foo]);
        let read = line(session, odd);
        assert!(read.blocked.is_some(), "{read:?}");
        assert_eq!(read.ids, [odd]);
        // 左右的能改：Hello 的范围到它为止，改它，后面的对象不动
        let before = (matrix_of(session, odd), matrix_of(session, foo));
        let outcome = edit_line(session, hello, "Hello!");
        assert_eq!(outcome.ids, [hello]);
        assert_eq!((matrix_of(session, odd), matrix_of(session, foo)), before);
        // 点它自己：改不了，什么也没动
        let version = session.version();
        let error = session
            .set_text_scoped(odd, "xx", crate::edit::TextScope::Line)
            .unwrap_err();
        assert!(matches!(error, EditError::Text(_)), "{error:?}");
        assert_eq!(session.version(), version);
    });
}

/// 看不见的文字（`Tr 3`，扫描件的 OCR 文字层那一类）和看得见的不混在一起：点看得见的，读到的只有看得见的。
#[test]
fn invisible_text_is_not_mixed_with_visible_text() {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
                  BT /F1 10 Tf 1 0 0 1 56 50 Tm (World) Tj ET \
                  BT /F1 10 Tf 3 Tr 1 0 0 1 20 50 Tm (HelloWorld) Tj ET";
    with_pdf(one_font_pdf(COURIER, stream), |_, session| {
        let ids = text_ids(session);
        let [hello, world, hidden] = [ids[0], ids[1], ids[2]];
        let read = line(session, hello);
        assert_eq!(read.ids, [hello, world], "{read:?}");
        assert_eq!(read.text, "Hello World");
        assert_eq!(line(session, hidden).ids, [hidden]);
        // 改看得见的：看不见的一动不动
        let hidden_before = (
            matrix_of(session, hidden),
            session.text_info(hidden).unwrap(),
        );
        edit_line(session, hello, "Hello Brave World");
        assert_eq!(matrix_of(session, hidden), hidden_before.0);
        assert_eq!(session.text_info(hidden).unwrap(), hidden_before.1);
    });
}

/// 文本组件不是普通文字：不跟着一起改，点它读不了行；组件旁边的普通文字读到的行里没有它。
#[test]
fn a_text_component_is_not_part_of_a_line() {
    with_pdf(
        one_font_pdf(COURIER, "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET"),
        |_, session| {
            let hello = text_ids(session)[0];
            let (component, _) = session
                .place_component(0, &component_spec("Label"), (60.0, 55.0))
                .unwrap();
            assert!(matches!(
                session.text_line(component),
                Err(EditError::NotText(id)) if id == component
            ));
            let read = line(session, hello);
            assert_eq!(read.ids, [hello], "{read:?}");
            let before = bounds_of(session, component);
            edit_line(session, hello, "Hello World");
            assert_eq!(bounds_of(session, component), before);
        },
    );
}

fn component_spec(content: &str) -> crate::component::ComponentSpec {
    crate::component::ComponentSpec {
        kind: crate::component::ComponentKind::Text,
        content: content.to_owned(),
        size: 10.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}
