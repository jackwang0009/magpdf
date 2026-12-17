//! 英文一行、几个对象：没碰到的对象不动、后面的只平移、碰到的重新生成；撤销、重做。
//!
//! 字体用 Courier（每个字 0.6 个字号宽），字号 10：每个字正好 6 pt，改字之后平移的距离是 6 的整数倍，放大一倍也是整数个
//! 像素，平移之后的像素能逐个对上。

use super::support::*;
use crate::edit::{ObjectId, Session, TextScope};

/// 三个词、三个对象，词和词之间隔一个字宽、文件里没有空格字符：`Hello`(20–50) `World`(56–86) `Foo`(92–110)，基线 y=50。
fn three_words() -> Vec<u8> {
    one_font_pdf(
        COURIER,
        "BT /F1 10 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
         BT /F1 10 Tf 1 0 0 1 56 50 Tm (World) Tj ET \
         BT /F1 10 Tf 1 0 0 1 92 50 Tm (Foo) Tj ET",
    )
}

#[track_caller]
fn close(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() < 0.01,
        "{what}：{actual} 不是 {expected}"
    );
}

fn ids3(session: &mut Session<'_>) -> [ObjectId; 3] {
    let ids = text_ids(session);
    assert_eq!(ids.len(), 3, "{ids:?}");
    [ids[0], ids[1], ids[2]]
}

/// 读一行：三个对象连成一行，词之间补一个空格，区间按字符数（补的空格不属于任何一段）。
#[test]
fn a_line_of_three_objects_is_read_as_one_text() {
    with_pdf(three_words(), |_, session| {
        let [a, b, c] = ids3(session);
        for clicked in [a, b, c] {
            let read = line(session, clicked);
            assert_eq!(read.ids, [a, b, c]);
            assert_eq!(read.text, "Hello World Foo");
            assert_eq!(read.blocked, None);
            let spans: Vec<(ObjectId, usize, usize)> = read
                .segments
                .iter()
                .map(|segment| (segment.id, segment.start, segment.end))
                .collect();
            assert_eq!(spans, [(a, 0, 5), (b, 6, 11), (c, 12, 15)]);
            assert!(
                read.segments
                    .iter()
                    .all(|segment| segment.font == "Courier")
            );
            // 包围盒是整行的：盖得住三个对象
            let bounds = read.bounds.expect("有包围盒");
            for id in [a, b, c] {
                let one = bounds_of(session, id);
                assert!(
                    bounds.left <= one.left + 0.01
                        && bounds.right >= one.right - 0.01
                        && bounds.bottom <= one.bottom + 0.01
                        && bounds.top >= one.top - 0.01,
                    "{bounds:?} 盖不住 {one:?}"
                );
            }
        }
    });
}

/// 改中间一个词、变长：前面的一个像素都没变，后面的平移整整多出来的宽度，改的那个编号不变、位置不变。
#[test]
fn replacing_a_middle_word_moves_only_what_follows() {
    with_pdf(three_words(), |lib, session| {
        let [a, b, c] = ids3(session);
        let before = render(session, 1.0);
        let (a_before, b_before, c_before) = (
            matrix_of(session, a),
            matrix_of(session, b),
            matrix_of(session, c),
        );
        let a_area = bounds_of(session, a);
        let c_area = bounds_of(session, c);

        let outcome = edit_line(session, b, "Hello Wonderful Foo");
        assert_eq!(outcome.ids, [a, b, c]);
        assert_eq!((outcome.tier, outcome.font_replaced), (1, false));
        assert!(outcome.substituted.is_empty());
        assert_eq!(
            object_texts(session),
            [
                (a, "Hello".to_owned()),
                (b, "Wonderful".to_owned()),
                (c, "Foo".to_owned())
            ]
        );
        // 位置：前面的不动；改的这一个左边不动；后面的右移 4 个字 = 24
        assert_eq!(matrix_of(session, a), a_before);
        close(matrix_of(session, b).e, b_before.e, "改的对象的左边");
        close(matrix_of(session, b).f, b_before.f, "改的对象的基线");
        close(matrix_of(session, c).e, c_before.e + 24.0, "后面的对象平移");
        close(matrix_of(session, c).f, c_before.f, "后面的对象基线不变");
        assert_eq!(
            (matrix_of(session, c).a, matrix_of(session, c).d),
            (c_before.a, c_before.d)
        );
        // 画面：前面的逐像素不变；后面的逐像素一样、只是右移了 24 个像素
        let after = render(session, 1.0);
        let page_h = 100.0;
        let a_px = pixels_of(
            page_h,
            1.0,
            (a_area.left, a_area.bottom, a_area.right, a_area.top),
        );
        assert!(same_in(&before, &after, a_px), "前面的词画面变了");
        let c_px = pixels_of(
            page_h,
            1.0,
            (c_area.left, c_area.bottom, c_area.right, c_area.top),
        );
        for y in c_px.1..c_px.3 {
            for x in c_px.0..c_px.2 {
                assert_eq!(
                    before.pixel(x, y),
                    after.pixel(x + 24, y),
                    "后面的词平移之后 ({x},{y}) 不一样"
                );
            }
        }
        // 这一行读出来是新的，存盘重开之后也是
        assert_eq!(line(session, a).text, "Hello Wonderful Foo");
        assert_saved_line(
            lib,
            session,
            "Hello Wonderful Foo",
            &["Wonderful", "Hello Wonderful"],
        );
    });
}

/// 撤销、重做：一步“改字”，对象、层级、编号、画面、保存出来的文件都回到原样。
#[test]
fn one_edit_is_one_undo_step_and_undo_restores_everything() {
    with_pdf(three_words(), |lib, session| {
        let [a, b, c] = ids3(session);
        settle(session);
        let snapshot = Snapshot::take(session);
        let steps = session.history().applied;

        edit_line(session, b, "Hello Wonderful Foo");
        let edited = Snapshot::take(session);
        let history = session.history();
        assert_eq!(history.applied, steps + 1);
        assert_eq!(history.entries[history.applied - 1].label, "改字");

        session.undo().unwrap();
        snapshot.assert_same_file(session, "撤销之后");
        assert_eq!(
            object_texts(session),
            [
                (a, "Hello".to_owned()),
                (b, "World".to_owned()),
                (c, "Foo".to_owned())
            ]
        );
        assert_saved_line(lib, session, "Hello World Foo", &["World Foo"]);

        session.redo().unwrap();
        edited.assert_same(session, "重做之后", false);
        assert_saved_line(lib, session, "Hello Wonderful Foo", &["Wonderful Foo"]);

        // 撤销了再改别的：重做的路断了，撤销还是回到原样
        session.undo().unwrap();
        edit_line(session, a, "Hullo World Foo");
        session.undo().unwrap();
        snapshot.assert_same(session, "改了别的再撤销之后", false);
    });
}

/// 在一个字的中间打字：这个字所在的对象重新生成，后面的平移；在词和词之间的空隙里打字：新字另成一个对象，紧跟在前一个词的
/// 对象上面，后面的平移。
#[test]
fn typing_inside_a_word_and_between_words() {
    with_pdf(three_words(), |lib, session| {
        let [a, b, c] = ids3(session);
        let mc = matrix_of(session, c);
        // 词里面：World → Wor-ld
        let outcome = edit_line(session, b, "Hello Wor-ld Foo");
        assert_eq!(outcome.ids, [a, b, c]);
        assert_eq!(
            object_texts(session),
            [
                (a, "Hello".to_owned()),
                (b, "Wor-ld".to_owned()),
                (c, "Foo".to_owned())
            ]
        );
        close(matrix_of(session, c).e, mc.e + 6.0, "后面的平移一个字宽");
        assert_saved_line(lib, session, "Hello Wor-ld Foo", &["Wor-ld Foo"]);
        session.undo().unwrap();

        // 词和词之间：World 和 Foo 的空隙后面打 “X ”
        let outcome = edit_line(session, b, "Hello World X Foo");
        assert_eq!(outcome.ids.len(), 4, "{outcome:?}");
        let added = outcome.ids[2];
        assert_eq!(outcome.ids, [a, b, added, c]);
        let order: Vec<ObjectId> = all_objects(session).into_iter().map(|o| o.id).collect();
        assert_eq!(order, [a, b, added, c], "新对象紧跟在 World 上面");
        assert_eq!(session.text_info(added).unwrap().text, "X ");
        close(
            matrix_of(session, added).e,
            92.0,
            "新对象从原来空隙的右边开始",
        );
        close(matrix_of(session, c).e, mc.e + 12.0, "后面的平移两个字宽");
        assert_eq!(line(session, a).text, "Hello World X Foo");
        assert_saved_line(lib, session, "Hello World X Foo", &["World X Foo"]);
        session.undo().unwrap();
        assert_eq!(text_ids(session), [a, b, c], "撤销之后新对象没了");
    });
}

/// 行首、行尾打字，删掉一个词、最后一个词，替换跨两个、三个对象，一次撤销一步。
#[test]
fn inserting_deleting_and_replacing_across_objects() {
    with_pdf(three_words(), |lib, session| {
        let [a, b, c] = ids3(session);
        settle(session);
        let original = Snapshot::take(session);
        let (ma, mb, mc) = (
            matrix_of(session, a),
            matrix_of(session, b),
            matrix_of(session, c),
        );

        // 行尾打字：最后一个对象多一个字
        let outcome = edit_line(session, a, "Hello World Foo!");
        assert_eq!(outcome.ids, [a, b, c]);
        assert_eq!(session.text_info(c).unwrap().text, "Foo!");
        assert_eq!(matrix_of(session, c), mc);
        assert_saved_line(lib, session, "Hello World Foo!", &["Foo!"]);
        session.undo().unwrap();

        // 删掉中间一个词和它前面的空隙：后面的左移 36
        let outcome = edit_line(session, a, "Hello Foo");
        assert_eq!(outcome.ids, [a, c], "{outcome:?}");
        assert_eq!(text_ids(session), [a, c], "World 对象删掉了");
        close(
            matrix_of(session, c).e,
            mc.e - 36.0,
            "后面的左移一个词加一个空隙",
        );
        assert_eq!(line(session, a).text, "Hello Foo");
        assert_saved_line(lib, session, "Hello Foo", &["Hello Foo"]);
        session.undo().unwrap();
        assert_eq!(text_ids(session), [a, b, c]);

        // 删掉最后一个词
        let outcome = edit_line(session, a, "Hello World");
        assert_eq!(outcome.ids, [a, b]);
        assert_eq!(text_ids(session), [a, b]);
        assert_eq!(matrix_of(session, b), mb);
        session.undo().unwrap();

        // 替换跨两个对象：lo World → p!
        let outcome = edit_line(session, a, "Help! Foo");
        assert_eq!(outcome.ids, [a, c], "{outcome:?}");
        assert_eq!(
            object_texts(session),
            [(a, "Help!".to_owned()), (c, "Foo".to_owned())]
        );
        close(matrix_of(session, a).e, ma.e, "留下的对象起点不动");
        close(matrix_of(session, c).e, mc.e - 36.0, "后面的左移 6 个字宽");
        assert_saved_line(lib, session, "Help! Foo", &["Help! Foo"]);
        session.undo().unwrap();

        // 替换跨三个对象：后面全换成一个字
        let outcome = edit_line(session, b, "Hi");
        assert_eq!(outcome.ids, [a], "{outcome:?}");
        assert_eq!(object_texts(session), [(a, "Hi".to_owned())]);
        assert_saved_line(lib, session, "Hi", &["Hi"]);
        session.undo().unwrap();
        original.assert_same(session, "全部撤销之后", false);
    });
}

/// 清空整行还是不行；换行这类控制字符也不行；一个字没变的“改”照样成功（点的对象重新生成一次）。
#[test]
fn refusals_leave_the_document_as_it_was() {
    with_pdf(three_words(), |_, session| {
        let [a, b, _] = ids3(session);
        let snapshot = Snapshot::take(session);
        let version = session.version();
        for bad in ["", "Hello\nWorld Foo", "Hel\tlo World Foo"] {
            let error = session
                .set_text_scoped(b, bad, TextScope::Line)
                .unwrap_err();
            assert!(
                matches!(error, crate::edit::EditError::Text(_)),
                "{bad:?}：{error:?}"
            );
        }
        assert_eq!(session.version(), version);
        snapshot.assert_same_file(session, "被拒绝之后");
        // 一个字没变
        let outcome = edit_line(session, a, "Hello World Foo");
        assert_eq!(outcome.ids.len(), 3);
        assert_eq!(object_texts(session)[0].1, "Hello");
    });
}

/// 范围是 `object`（属性面板的文字框、老办法）：只换点到的这一个对象，别的对象一动不动，连平移也没有。
#[test]
fn object_scope_changes_only_the_object() {
    with_pdf(three_words(), |lib, session| {
        let [a, b, c] = ids3(session);
        let (ma, mc) = (matrix_of(session, a), matrix_of(session, c));
        let (_, outcome) = session.set_text(b, "Earth").unwrap();
        assert_eq!(outcome.ids, [b]);
        assert_eq!(
            object_texts(session),
            [
                (a, "Hello".to_owned()),
                (b, "Earth".to_owned()),
                (c, "Foo".to_owned())
            ]
        );
        assert_eq!(matrix_of(session, a), ma);
        assert_eq!(matrix_of(session, c), mc, "后面的对象没有平移");
        assert_saved_line(lib, session, "Hello Earth Foo", &["Earth"]);
        // 换成更长的字：后面的对象不让位，压在一起，整行就读不出来了（压在一起的对象不一起改）
        session.set_text(b, "Wonderful").unwrap();
        assert!(line(session, a).ids == [a], "压在一起的对象各读各的");
        // 范围 object 也只有“缺的字换字体”：这个对象里写中文
        let (_, outcome) = session.set_text(b, "你好").unwrap();
        assert!(
            outcome.font_replaced && outcome.substituted == ['你', '好'],
            "{outcome:?}"
        );
        assert_eq!(outcome.ids, [b]);
        assert_eq!(session.text_info(b).unwrap().text, "你好");
    });
}

/// 英文的行里打中文：同一行里没有谁的字体有，用系统字体（黑体）；字体已替换，说出是哪几个字、换成了什么。
/// 衬线字体（Times）配宋体一类。
#[test]
fn chinese_typed_into_an_english_line_uses_a_system_font() {
    for (font, label) in [(HELVETICA, "Helvetica"), (TIMES, "Times")] {
        let stream = "BT /F1 12 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET";
        with_pdf(one_font_pdf(font, stream), |lib, session| {
            let id = text_ids(session)[0];
            let outcome = edit_line(session, id, "Hello 你好");
            if !outcome.font_replaced {
                return skip("机器上没有中文字体");
            }
            assert_eq!(outcome.tier, 3, "{label}：{outcome:?}");
            assert_eq!(outcome.substituted, ['你', '好'], "{label}");
            assert!(outcome.substitute_font.is_some(), "{label}");
            // “Hello ” 还是原来的字体，“你好” 是新对象
            assert_eq!(outcome.ids.len(), 2, "{label}：{outcome:?}");
            assert_eq!(
                session.text_info(outcome.ids[0]).unwrap().font,
                label_font(label)
            );
            // 空格跟着新字（“Hello” 这个对象不用重新生成）
            assert_eq!(session.text_info(outcome.ids[1]).unwrap().text, " 你好");
            assert_eq!(outcome.ids[0], id);
            assert_eq!(matrix_of(session, id).e, 20.0);
            assert_eq!(line(session, id).text, "Hello 你好");
            assert_saved_line(lib, session, "Hello 你好", &["Hello 你好", "o 你"]);
            eprintln!("{label}：中文用了 {:?}", outcome.substitute_font);
        });
    }
}

fn label_font(label: &str) -> &'static str {
    match label {
        "Times" => "Times-Roman",
        _ => "Helvetica",
    }
}

/// 新字沿用旧字的样式：颜色、字号、渲染模式；新对象也一样。
#[test]
fn new_characters_follow_the_style_of_the_old_ones() {
    let stream = "1 0 0 rg BT /F1 14 Tf 1 0 0 1 20 50 Tm (Hello) Tj ET \
                  0 0 1 rg BT /F1 14 Tf 1 0 0 1 70.4 50 Tm (World) Tj ET";
    with_pdf(one_font_pdf(COURIER, stream), |_, session| {
        let [a, b] = {
            let ids = text_ids(session);
            [ids[0], ids[1]]
        };
        let color_of = |session: &mut Session<'_>, id: ObjectId| {
            let z = all_objects(session)
                .into_iter()
                .find(|o| o.id == id)
                .unwrap()
                .z;
            session
                .page(0)
                .unwrap()
                .object(z)
                .unwrap()
                .fill_color()
                .unwrap()
        };
        let (red, blue) = (color_of(session, a), color_of(session, b));
        assert_ne!(red, blue);
        // 红色的词里打字：红色；蓝色的词里打字：蓝色
        let outcome = edit_line(session, a, "Helloo World");
        assert_eq!(outcome.ids, [a, b]);
        assert_eq!(color_of(session, a), red);
        assert_eq!(color_of(session, b), blue);
        let outcome = edit_line(session, a, "Helloo Worlds");
        assert_eq!(color_of(session, outcome.ids[1]), blue);
        assert_eq!(session.text_info(a).unwrap().size, 14.0);
    });
}

/// Arial 在 32–126 上的字宽（千分之一字号），简单编码 TrueType 字体的 `/Widths`。
const ARIAL_WIDTHS: &str = "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 \
    556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 \
    667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 \
    278 278 278 469 556 333 \
    556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 \
    334 260 334 584";

/// 不嵌入的简单编码 TrueType（Arial，WinAnsi，带 `/Widths`）：一行三个词，改的办法和标准字体一样；字体名不变，
/// 汉字用系统字体另写一段，英文还是原来的字体。
#[test]
fn a_non_embedded_truetype_font_with_widths_edits_like_a_standard_one() {
    let font = format!(
        "<< /Type /Font /Subtype /TrueType /BaseFont /Arial /FirstChar 32 /LastChar 126 \
         /Widths [{ARIAL_WIDTHS}] /Encoding /WinAnsiEncoding \
         /FontDescriptor << /Type /FontDescriptor /FontName /Arial /Flags 32 \
         /FontBBox [-665 -325 2000 1006] /ItalicAngle 0 /Ascent 905 /Descent -212 \
         /CapHeight 716 /StemV 80 >> >>"
    );
    // 字号 12：Total 宽 26.676，paid: 宽 26.016，词和词之间隔一个空格（0.278 em = 3.336 pt），文件里没有空格字符
    let stream = "BT /F1 12 Tf 1 0 0 1 20 50 Tm (Total) Tj ET \
                  BT /F1 12 Tf 1 0 0 1 50.012 50 Tm (paid:) Tj ET \
                  BT /F1 12 Tf 1 0 0 1 79.364 50 Tm (1200) Tj ET";
    with_pdf(one_font_pdf(&font, stream), |lib, session| {
        let ids = text_ids(session);
        assert_eq!(ids.len(), 3, "{ids:?}");
        let read = line(session, ids[1]);
        assert_eq!(read.text, "Total paid: 1200");
        assert_eq!(read.ids, ids);
        assert!(
            read.segments.iter().all(|segment| segment.font == "Arial"),
            "{:?}",
            read.segments
        );
        let before_total = bounds_of(session, ids[0]);
        let before_paid = bounds_of(session, ids[1]);

        // 只改最后一个词：前两个对象不动，字体还是 Arial，不提示换字体
        let outcome = edit_line(session, ids[0], "Total paid: 1300");
        assert!(!outcome.font_replaced && outcome.substituted.is_empty());
        assert_eq!(outcome.ids, ids);
        assert_eq!(bounds_of(session, ids[0]), before_total);
        assert_eq!(bounds_of(session, ids[1]), before_paid);
        assert_eq!(line(session, ids[0]).text, "Total paid: 1300");
        assert_eq!(session.text_info(ids[2]).unwrap().font, "Arial");

        // 在中间插字：后面的对象右移，前面的不动
        edit_line(session, ids[0], "Total amount paid: 1300");
        assert_eq!(line(session, ids[0]).text, "Total amount paid: 1300");
        assert_eq!(bounds_of(session, ids[0]), before_total);

        // 打汉字：缺的字用系统字体另写一段，英文还是 Arial
        let outcome = edit_line(session, ids[0], "Total amount paid: 1300 元");
        assert_eq!(outcome.substituted, ['元']);
        let read = line(session, ids[0]);
        assert_eq!(read.text, "Total amount paid: 1300 元");
        let fonts: Vec<&str> = read.segments.iter().map(|s| s.font.as_str()).collect();
        assert!(fonts.len() >= 2, "{fonts:?}");
        assert!(
            fonts[..fonts.len() - 1].iter().all(|font| *font == "Arial"),
            "英文还是 Arial：{fonts:?}"
        );
        assert_ne!(fonts[fonts.len() - 1], "Arial", "汉字换了字体：{fonts:?}");
        assert_saved_line(
            lib,
            session,
            "Total amount paid: 1300 元",
            &["Total", "paid: 1300", "1300 元"],
        );
    });
}

/// 新旧一样宽的改字：后面的对象一动不动，也不算改动过，改动的地方只有被改的那个对象所在的一片
/// （界面只重画和它相交的瓦片，五千个对象的一页上多重画一块就多花一百来毫秒）。
#[test]
fn a_same_width_edit_reports_only_the_touched_object() {
    with_pdf(three_words(), |_, session| {
        let [a, b, c] = ids3(session);
        let (change, outcome) = session
            .set_text_scoped(b, "Hello Wxrld Foo", TextScope::Line)
            .expect("改得了");
        assert_eq!(outcome.ids, [a, b, c]);
        let page = &change.pages[0];
        assert_eq!(page.modified, [b], "{page:?}");
        assert!(page.added.is_empty() && page.removed.is_empty(), "{page:?}");
        let area = page.area.expect("改动的地方");
        assert!(
            area.left >= bounds_of(session, a).right - 0.01
                && area.right <= bounds_of(session, c).left + 0.01,
            "改动的地方只有 World 这一片：{area:?}"
        );
        // 宽了就不一样：后面的 Foo 跟着挪，也算改动
        let (change, _) = session
            .set_text_scoped(b, "Hello Wxrldd Foo", TextScope::Line)
            .expect("改得了");
        assert_eq!(change.pages[0].modified, [b, c], "{:?}", change.pages[0]);
    });
}
