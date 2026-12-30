//! 字距：`TJ` 里的字偶距、`Tc`（字符间距）、`Tw`（词间距）、`Tz`（水平缩放）。重新生成的对象没有地方写 `Tc`/`Tw`，
//! `Tz` 折进文字矩阵。这里看清楚：没碰到的对象不受影响，碰到的对象里没改的字留在哪里。

use super::support::*;
use crate::edit::Session;

/// 一个对象每个字的左边（页面坐标），按字的先后，用 PDFium 的文字页读。
fn char_lefts(session: &mut Session<'_>, id: crate::edit::ObjectId) -> Vec<(char, f32)> {
    let z = all_objects(session)
        .into_iter()
        .find(|o| o.id == id)
        .unwrap()
        .z;
    let page = session.page(0).unwrap();
    let handle = page.object(z).unwrap().handle_id();
    let text = page.text().unwrap();
    (0..text.char_count())
        .filter(|&i| text.text_object_id(i) == Some(handle))
        .filter_map(|i| {
            let (x, _) = text.char_origin(i)?;
            Some((char::from_u32(text.unicode(i)?)?, x as f32))
        })
        .collect()
}

#[track_caller]
fn assert_lefts(actual: &[(char, f32)], expected: &[(char, f32)], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}：字数 {actual:?}");
    for (a, e) in actual.iter().zip(expected) {
        assert_eq!(a.0, e.0, "{what}");
        assert!(
            (a.1 - e.1).abs() < 0.03,
            "{what}：{actual:?} 不是 {expected:?}"
        );
    }
}

/// `TJ` 里小的字偶距（零点几个点）：改后面的字，前面没改的字还在原来的位置上；改的字用字体的进距接在后面。
#[test]
fn small_kerning_is_kept_for_the_characters_that_did_not_change() {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm [(He) -50 (llo) 80 (Wor) -30 (ld)] TJ ET";
    with_pdf(one_font_pdf(COURIER, stream), |lib, session| {
        let id = text_ids(session)[0];
        assert_eq!(line(session, id).text, "HelloWorld");
        let before = char_lefts(session, id);
        // 字偶距：He|llo 之间 +0.5，llo|Wor 之间 -0.8，Wor|ld 之间 +0.3
        assert!(
            (before[2].1 - 32.5).abs() < 0.03 && (before[5].1 - 49.7).abs() < 0.03,
            "{before:?}"
        );
        edit_line(session, id, "HelloWorld!");
        let after = char_lefts(session, id);
        assert_lefts(&after[..10], &before, "没改的字留在原来的位置");
        assert_eq!(after[10].0, '!');
        assert!(
            (after[10].1 - (before[9].1 + 6.0)).abs() < 0.03,
            "{after:?}"
        );
        // 改中间的字：左边的字不动，右边的字平移新旧宽度的差
        edit_line(session, id, "HelloWXrld!");
        assert_eq!(session.text_info(id).unwrap().text, "HelloWXrld!");
        assert_saved_line(lib, session, "HelloWXrld!", &["HelloWXrld!"]);
    });
}

/// `Tz` 水平缩放折进文字矩阵：重新生成之后字距不变。
#[test]
fn horizontal_scaling_survives_regeneration() {
    let stream = "BT /F1 10 Tf 150 Tz 1 0 0 1 20 50 Tm (HelloWorld) Tj ET";
    with_pdf(one_font_pdf(COURIER, stream), |lib, session| {
        let id = text_ids(session)[0];
        let before = char_lefts(session, id);
        edit_line(session, id, "HelloWorld!");
        let after = char_lefts(session, id);
        assert_lefts(&after[..10], &before, "水平缩放还在");
        assert!(
            (after[10].1 - (before[9].1 + 9.0)).abs() < 0.03,
            "{after:?}"
        );
        assert_saved_line(lib, session, "HelloWorld!", &["HelloWorld!"]);
    });
}

/// 字距（`Tc`）、词距（`Tw`）：重新生成的对象没有地方写它们（PDFium 的内容流生成器不写 Tc/Tw）。词距拉开的是空格后面的
/// 空隙，那里本来就有空格字符，没改的字用 `FPDFText_SetPositions` 钉在原处；字距拉开的是每两个字之间，钉了 PDFium 会在
/// 里面生成空格，所以不钉，没改的字按字体的进距重排——这是已知的限制，这个测试把现状记下来：文字是对的、能复制能搜索，
/// 位置变了。
#[test]
fn character_spacing_is_lost_and_word_spacing_stays_when_the_object_is_regenerated() {
    for (label, stream, new_text, text_before, moves) in [
        (
            "Tc",
            "BT /F1 10 Tf 2 Tc 1 0 0 1 20 50 Tm (HelloWorld) Tj ET",
            "HelloWorld!",
            "HelloWorld",
            true,
        ),
        (
            "Tw",
            "BT /F1 10 Tf 10 Tw 1 0 0 1 20 50 Tm (Hello World Foo) Tj ET",
            "Hello World Foo!",
            "Hello World Foo",
            false,
        ),
    ] {
        with_pdf(one_font_pdf(COURIER, stream), |lib, session| {
            let id = text_ids(session)[0];
            assert_eq!(line(session, id).text, text_before, "{label}");
            let before = char_lefts(session, id);
            edit_line(session, id, new_text);
            let after = char_lefts(session, id);
            assert_eq!(after.len(), new_text.chars().count(), "{label}");
            if moves {
                let moved = after
                    .iter()
                    .zip(&before)
                    .any(|(a, b)| (a.1 - b.1).abs() > 0.5);
                assert!(moved, "{label}：现在字距被丢了，没改的字的位置会变");
            } else {
                assert_lefts(&after[..before.len()], &before, label);
            }
            assert_eq!(line(session, id).text, new_text, "{label}");
            assert_saved_line(lib, session, new_text, &[new_text]);
        });
    }
}

/// `TJ` 里大的间隙（PDFium 当成空格）：原来是一个对象，改字之后各段留在原来的位置，段和段之间还是原来的空隙。
#[test]
fn big_kerning_gaps_keep_their_place_by_splitting_the_object() {
    let stream = "BT /F1 10 Tf 1 0 0 1 20 50 Tm [(He) -300 (llo) -300 (World)] TJ ET";
    with_pdf(one_font_pdf(COURIER, stream), |lib, session| {
        let id = text_ids(session)[0];
        let read = line(session, id);
        assert_eq!(read.text, "He llo World");
        let before = char_lefts(session, id);
        let outcome = edit_line(session, id, "He llo World!");
        // 后面的段留在原来的位置，只有最后一段多了一个字
        assert!(outcome.ids.len() >= 2, "{outcome:?}");
        assert_eq!(line(session, id).text, "He llo World!");
        let lefts: Vec<(char, f32)> = outcome
            .ids
            .iter()
            .flat_map(|id| char_lefts(session, *id))
            .collect();
        let real_before: Vec<(char, f32)> = before.into_iter().filter(|c| c.0 != ' ').collect();
        assert_lefts(
            &lefts[..real_before.len()],
            &real_before,
            "原来的字都在原来的位置",
        );
        assert_saved_line(lib, session, "He llo World!", &["World!"]);
    });
}
