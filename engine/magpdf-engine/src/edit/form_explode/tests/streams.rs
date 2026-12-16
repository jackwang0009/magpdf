//! 拆出来的对象在存出来的内容流里写在哪里：先后要和页面上的层级一样（不光看画面：画面一样不等于先后对，
//! 不重叠的两个对象换了先后看不出来），不管页面内容是一条流还是几条流。

use magpdf_content::pdf::pages::Contents;

use super::*;
use crate::component::{ComponentKind, ComponentSpec};

/// 存出来的这份文件第 0 页的内容流，按 `/Contents` 里的先后拼起来。
fn page_content(bytes: &[u8]) -> String {
    let pdf = PdfDocument::load(bytes.to_vec()).expect("存出来的文件读得进");
    let info = walk_pages(&pdf)
        .into_iter()
        .next()
        .flatten()
        .expect("有第 0 页");
    let numbers: Vec<u32> = match &info.contents {
        Contents::None => Vec::new(),
        Contents::Single(number) => vec![*number],
        Contents::Array(list) => list.iter().flatten().copied().collect(),
    };
    numbers
        .iter()
        .filter_map(|number| match pdf.object(*number)? {
            PdfObject::Stream(stream) => {
                Some(String::from_utf8_lossy(&pdf.decode_stream(&stream)).into_owned())
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `needles` 依次出现在 `content` 里，后一个在前一个后面。
#[track_caller]
fn assert_in_order(content: &str, needles: &[&str], what: &str) {
    let mut from = 0;
    for needle in needles {
        match content[from..].find(needle) {
            Some(at) => from += at + needle.len(),
            None => panic!("{what}：“{needle}”不在它该在的位置\n{content}"),
        }
    }
}

/// 灰块、红块、蓝块、绿块、黑块：灰块在 Form 下面，黑块在 Form 上面，红蓝绿是 Form 里的三块。
const FIVE: [&str; 5] = [
    "15 5 60 40 re",
    "0 0 40 20 re",
    "50 10 40 30 re",
    "10 40 30 20 re",
    "40 20 30 30 re",
];

fn text_spec() -> ComponentSpec {
    ComponentSpec {
        kind: ComponentKind::Text,
        content: "ABC".to_owned(),
        size: 12.0,
        ec_level: None,
        color: None,
        border: None,
        date_format: None,
        checkbox: None,
        extra: Default::default(),
    }
}

#[test]
fn one_stream_keeps_the_layer_order() {
    with_pdf(layered().pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        session.explode_form(form).unwrap();
        let saved = session.save_full().unwrap();
        assert_in_order(&page_content(&saved.bytes), &FIVE, "完整重写");
        let saved = session.save_incremental().unwrap();
        assert_in_order(&page_content(&saved.bytes), &FIVE, "增量保存");
    });
}

#[test]
fn three_streams_keep_the_layer_order() {
    with_pdf(three_streams().pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        // 拆得开的话先后要对；拆不开也是可以的，但那样 Form 还在（见 `edits` 里的说明），这里要它拆开。
        session.explode_form(form).unwrap();
        let saved = session.save_full().unwrap();
        assert_in_order(&page_content(&saved.bytes), &FIVE, "完整重写");
        let saved = session.save_incremental().unwrap();
        assert_in_order(&page_content(&saved.bytes), &FIVE, "增量保存");
    });
}

/// Form 在后一条流里，它下面还有同一条流里的对象：拆出来的对象要么先后对（在存出来的内容流里一样），要么拒绝、文档不变。
#[test]
fn a_form_after_other_objects_of_a_later_stream_keeps_the_layer_order_or_is_refused() {
    let mut sample = Sample::new(BLOCKS);
    sample.contents = "[4 0 R 6 0 R]".to_owned();
    sample.content = format!("{RGB} 0.5 0.5 0.5 rg 15 5 60 40 re f");
    sample.extra = vec![stream(
        "",
        b"0 0 0 rg 40 20 30 30 re f q 1 0 0 1 20 10 cm /Fm1 Do Q",
    )];
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        let picture = render(session, 0);
        let snapshot = Snapshot::take(session, 0);
        match session.explode_form(form) {
            Ok(_) => {
                eprintln!("后一条流里的 Form：拆开了");
                assert_same_picture(&picture, &render(session, 0), "内存里");
                let saved = session.save_full().unwrap();
                // 灰块、黑块（Form 下面）、红蓝绿
                assert_in_order(
                    &page_content(&saved.bytes),
                    &[
                        "15 5 60 40 re",
                        "40 20 30 30 re",
                        "0 0 40 20 re",
                        "50 10 40 30 re",
                        "10 40 30 20 re",
                    ],
                    "完整重写",
                );
            }
            Err(error) => {
                eprintln!("后一条流里的 Form：拒绝：{error}");
                assert!(
                    matches!(&error, EditError::FormNotExplodable(message) if message.contains("页面内容分成了几段")),
                    "{error:?}"
                );
                snapshot.assert_unchanged(session, 0, "被拒绝之后");
            }
        }
    });
}

/// 页面上先放了一个组件（它的内容在追加的另一条流里，在最上面）：拆出来的对象还在原来那条流里，组件还在最上面。
#[test]
fn a_component_stream_stays_on_top() {
    with_pdf(layered().pdf(), |_, session, _| {
        session
            .place_component(0, &text_spec(), (20.0, 90.0))
            .unwrap();
        let form = forms(session, 0)[0];
        session.explode_form(form).unwrap();
        let mut needles = FIVE.to_vec();
        needles.push("/MagComponent");
        let saved = session.save_full().unwrap();
        assert_in_order(&page_content(&saved.bytes), &needles, "完整重写");
        let saved = session.save_incremental().unwrap();
        assert_in_order(&page_content(&saved.bytes), &needles, "增量保存");
    });
}
