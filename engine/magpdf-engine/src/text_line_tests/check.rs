//! `text.checkText`：改字前问会换哪些字的字体、会不会被拒绝。问到的和随后真的改字一致；问多少次都不改文档。

use pdfium_sys::{Document, Library};

use super::support::*;
use crate::component::{ComponentKind, ComponentSpec};
use crate::edit::{EditError, ObjectId, Session, TextScope};

/// 问一声，再真的改（改成了撤销回去）：换了哪些字、换成什么字体要和问到的一样，改不了的原因一个字不差。返回问到的
/// 原因和换了的字。
#[track_caller]
fn agree(
    session: &mut Session<'_>,
    id: ObjectId,
    text: &str,
    scope: TextScope,
) -> (Option<String>, Vec<char>) {
    let version = session.version();
    let check = session.check_text(id, text, scope).expect("问得了");
    assert_eq!(session.version(), version);
    match session.set_text_scoped(id, text, scope) {
        Ok((_, outcome)) => {
            assert!(check.blocked.is_none(), "{text}：{:?}", check.blocked);
            assert_eq!(check.substituted, outcome.substituted, "{text}");
            assert_eq!(check.substitute_font, outcome.substitute_font, "{text}");
            session.undo().expect("撤销");
            (None, check.substituted)
        }
        Err(error) => {
            let blocked = check.blocked.as_ref().map(ToString::to_string);
            assert_eq!(blocked, Some(error.to_string()), "{text}");
            assert!(check.substituted.is_empty() && check.substitute_font.is_none());
            (blocked, Vec::new())
        }
    }
}

/// 三个词、三个对象（Courier 10pt）。
fn three_words() -> Vec<u8> {
    one_font_pdf(
        COURIER,
        "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
         BT /F1 10 Tf 1 0 0 1 56 50 Tm (World) Tj ET \
         BT /F1 10 Tf 1 0 0 1 92 50 Tm (Foo) Tj ET",
    )
}

/// 中文 `提单号`（黑体子集）接英文 `BL-0042`（Helvetica），一行。
fn bill_of_lading() -> [Run; 2] {
    [
        Run::new("提单号", Face::Hei, 12.0, (20.0, 50.0)),
        Run::new("BL-0042", Face::Helvetica, 12.0, (62.0, 50.0)),
    ]
}

#[test]
fn answers_match_what_editing_then_does() {
    with_pdf(three_words(), |_, session| {
        let ids = text_ids(session);
        for (text, scope) in [
            ("Hello Wonderful Foo", TextScope::Line),
            ("Hello World Foo!", TextScope::Line),
            ("Hello World Foo", TextScope::Line),
            ("Wide", TextScope::Object),
        ] {
            assert_eq!(agree(session, ids[1], text, scope), (None, Vec::new()));
        }
        // Courier 没有中文：换字体（机器上一款中文字体都没有的话，问和改都说同一个原因）
        for (text, scope) in [
            ("Hello 世界 Foo", TextScope::Line),
            ("Wor中ld", TextScope::Object),
        ] {
            let (blocked, substituted) = agree(session, ids[1], text, scope);
            assert!(blocked.is_some() || !substituted.is_empty(), "{text}");
        }
        // 哪款字体都没有的字、从右往左的字、换行
        for text in ["Hello \u{10FFFD} Foo", "Hello שלום Foo", "Hello\nFoo"] {
            let (blocked, _) = agree(session, ids[1], text, TextScope::Line);
            assert!(blocked.is_some(), "{text:?}");
        }
    });
    // 转了 90° 的页，`TJ` 带字距
    let kerned = "BT /F1 12 Tf 1 0 0 1 20 100 Tm [(Hel) -120 (lo)] TJ ET";
    with_pdf(
        raw_pdf(200.0, 200.0, 90, kerned, &[HELVETICA]),
        |_, session| {
            let ids = text_ids(session);
            for text in ["Help", "Héllo €", "Hel汉lo"] {
                agree(session, ids[0], text, TextScope::Line);
            }
        },
    );
    // 不带 `/Encoding` 的标准字体写不了 é（整个字换字体），带 WinAnsiEncoding 的写得了
    let plain = "BT /F1 12 Tf 10 50 Td (Hello) Tj ET";
    let winansi = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica \
                   /Encoding /WinAnsiEncoding >>";
    for font in [HELVETICA, winansi] {
        with_pdf(one_font_pdf(font, plain), |_, session| {
            let ids = text_ids(session);
            agree(session, ids[0], "Héllo", TextScope::Object);
        });
    }
    with_runs(300.0, 100.0, &bill_of_lading(), |_, session| {
        let ids = text_ids(session);
        for (clicked, text, scope) in [
            (0, "提单号码 BL-0042", TextScope::Line),
            (0, "提单号 BL-0043", TextScope::Line),
            (0, "提货单 BL-0042", TextScope::Line),
            (0, "提单号X", TextScope::Object),
            (1, "提单号 BL-0042柒", TextScope::Line),
            (1, "提单号 BL-OO42", TextScope::Line),
            (1, "BL-0042 ©", TextScope::Object),
        ] {
            agree(session, ids[clicked], text, scope);
        }
    });
}

#[test]
fn asking_a_hundred_times_leaves_the_saved_file_as_it_was() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    // 中文那一段嵌着子集字体：换字体时改字要往文档里嵌字体，问一声不能嵌。缺中文字体的机器上只用西文那一页
    let pdf = pdfium_pdf(&lib, 300.0, 100.0, &bill_of_lading()).unwrap_or_else(three_words);
    let open = || {
        let doc = Document::load_bytes(&lib, pdf.clone(), None).expect("打开");
        let mut session = Session::from_document(&lib, doc);
        let ids = text_ids(&mut session);
        (session, ids)
    };
    let (mut asked, ids) = open();
    let (mut quiet, _) = open();
    let saved = |session: &Session<'_>| {
        let full = session.save_full().expect("保存").bytes;
        let appended = session.save_incremental().expect("增量保存").bytes;
        (without_file_id(&full), without_file_id(&appended))
    };
    let before = saved(&quiet);
    assert_eq!(saved(&quiet), before, "存两次是一样的");

    let texts = [
        "提单号 柒世界",
        "Hello 中文 BL",
        "BL-0042 new",
        "Hello \u{10FFFD}",
        "",
        "提单号 BL-0042",
    ];
    for i in 0..100 {
        let text = texts[i % texts.len()];
        let scope = if i % 7 == 0 {
            TextScope::Object
        } else {
            TextScope::Line
        };
        asked.check_text(ids[i % 2], text, scope).expect("问得了");
    }
    assert_eq!(asked.version(), quiet.version());
    assert!(!asked.can_undo());
    assert_eq!(saved(&asked), before);

    // 问过之后真的改，改出来的也和没问过的一样
    for session in [&mut asked, &mut quiet] {
        edit_line(session, ids[0], "提单号 中文 BL-0042");
    }
    assert_eq!(saved(&asked), saved(&quiet));
}

/// 两页共用一条内容流：原有的文字改不了。
fn shared_stream() -> Vec<u8> {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET";
    let page = b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] \
                 /Resources << /Font << /F1 6 0 R >> >> /Contents 5 0 R >>"
        .to_vec();
    minimal_pdf(&[
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page.clone(),
        page,
        format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        )
        .into_bytes(),
        COURIER.as_bytes().to_vec(),
    ])
}

#[test]
fn whatever_editing_would_refuse_is_reported_instead_of_failing() {
    with_pdf(three_words(), |_, session| {
        let ids = text_ids(session);
        let [a, b, c] = [ids[0], ids[1], ids[2]];
        let locked = Some(EditError::UserLocked.to_string());
        session.set_meta(&[b], None, Some(true)).expect("锁定");
        assert_eq!(agree(session, b, "Bye", TextScope::Line).0, locked);
        session.set_meta(&[b], None, Some(false)).expect("解锁");
        // 同一行里要跟着平移的对象锁着：改宽了不行，一样宽照改
        session.set_meta(&[c], None, Some(true)).expect("锁定");
        assert_eq!(
            agree(session, b, "Hello Wonderful Foo", TextScope::Line).0,
            locked
        );
        assert_eq!(
            agree(session, b, "Hello Earth Foo", TextScope::Line).0,
            None
        );
        assert_eq!(agree(session, a, "Hi", TextScope::Object).0, None);

        // 空文字：什么也不说
        let empty = session.check_text(a, "", TextScope::Line).expect("问得了");
        assert!(empty.substituted.is_empty() && empty.blocked.is_none());
        // 不存在、不是能改字的文字对象：照样报错
        let missing = session.check_text(ObjectId(999_999), "x", TextScope::Line);
        assert!(
            matches!(missing, Err(EditError::NoObject(_))),
            "{missing:?}"
        );
        let spec = ComponentSpec {
            kind: ComponentKind::Text,
            content: "组件".to_owned(),
            size: 10.0,
            ec_level: None,
            color: None,
            border: None,
            date_format: None,
            checkbox: None,
            extra: Default::default(),
        };
        let (component, _) = session
            .place_component(0, &spec, (200.0, 90.0))
            .expect("置入");
        let (shape, _) = session
            .insert_shape(
                0,
                &crate::edit::ShapeSpec {
                    kind: magpdf_ipc::messages::ShapeKind::Rect,
                    from: (10.0, 10.0),
                    to: (30.0, 30.0),
                    radius: 0.0,
                    fill: None,
                    stroke: Some(crate::edit::Paint::Rgb([0, 0, 0])),
                    line_width: 1.0,
                    dash: magpdf_ipc::messages::LineDash::Solid,
                    opacity: 1.0,
                },
            )
            .expect("画图形");
        for id in [component, shape] {
            let refused = session.check_text(id, "x", TextScope::Line);
            assert!(matches!(refused, Err(EditError::NotText(_))), "{refused:?}");
        }
    });

    with_pdf(shared_stream(), |_, session| {
        let ids = text_ids(session);
        let (blocked, _) = agree(session, ids[0], "Bye", TextScope::Line);
        assert!(blocked.is_some());
        let refused = session
            .check_text(ids[0], "Bye", TextScope::Line)
            .expect("问得了")
            .blocked;
        assert!(
            matches!(refused, Some(EditError::PageNotEditable { page: 0, .. })),
            "{refused:?}"
        );
    });

    // 文字剪切：被别的字剪着的、剪别的东西的，改了会丢剪切；矩形剪着的照改
    let clips = "q BT /F1 40 Tf 7 Tr 20 20 Td (HI) Tj ET BT /F1 12 Tf 0 Tr 20 30 Td (Inside) Tj ET Q \
                 q 0 0 60 200 re W n BT /F1 12 Tf 0 g 10 80 Td (Clipped) Tj ET Q";
    with_pdf(one_font_pdf(COURIER, clips), |_, session| {
        let ids = text_ids(session);
        for id in [ids[0], ids[1]] {
            let (blocked, _) = agree(session, id, "XY", TextScope::Object);
            assert!(blocked.is_some_and(|reason| reason.contains("剪")));
        }
        assert_eq!(agree(session, ids[2], "Cut", TextScope::Object).0, None);
    });
}
