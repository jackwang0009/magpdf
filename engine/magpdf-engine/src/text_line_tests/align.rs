//! 靠右、居中的栏位改了数值以后照原来对齐。样本照报关软件（Crystal Reports）导出的单据拼：整页先 `cm` 把原点挪到左上角，
//! 页边一个剪切，每个栏位一个矩形剪切，字贴着框排。包得住字的剪切 PDFium 解析时就去掉了，栏位框要从打开时的内容里找。
//! 下方的合计块没有栏位框（存盘重开过的页也没有了），按同一栏别的行认。

use std::sync::Arc;

use super::support::*;
use crate::edit::{ObjectId, Session, TextScope};

/// 栏位框高 11.05 pt，里面一行 8.2 pt 的 Helvetica，基线离框顶 9.5 pt。`texts` 是这个框里的几段（起点 x、字）。
fn field(left: f32, width: f32, top: f32, texts: &[(f32, &str)]) -> String {
    let mut out = format!("q\n{left} -{top} {width} -11.05 re\nW\nn\nBT\n/F1 8.2 Tf\n");
    for (x, text) in texts {
        out.push_str(&format!("1 0 0 1 {x} -{} Tm\n({text}) Tj\n", top + 9.5));
    }
    out.push_str("ET\nQ\n");
    out
}

// 页面上文字对象的层级（按内容流的先后）
const AMOUNT: usize = 0;
const SECOND_AMOUNT: usize = 1;
const PERCENT: usize = 2;
const CENTERED: usize = 3;
const LEFT: usize = 4;
const TOTAL: usize = 5;
const CURRENCY: usize = 6;
const NUMBER: usize = 7;
const NO_BOX: usize = 8;

/// 靠右的字右端离框右边 0.3 pt 左右，靠左的字左端离框左边 0.3 pt。
fn form() -> Vec<u8> {
    let mut stream = String::from("1 0 0 1 0 792 cm\nq\n18 -774 576 756 re\nW\nn\n");
    // （框左，框宽，框顶离页顶，文字起点，字）：前两行是同一栏的金额，右端对齐
    for (left, width, top, x, text) in [
        (495.0, 92.25, 359.65, 548.2, "      419.42"),
        (495.0, 92.25, 370.7, 545.9, "     3264.20"),
        (400.0, 60.0, 359.65, 436.45, "38.2%"),
        (300.0, 80.0, 359.65, 325.9, "98 CTN"),
        (40.0, 200.0, 359.65, 40.3, "Widget parts"),
        (40.0, 200.0, 400.0, 40.3, "Total:      419.42"),
    ] {
        stream.push_str(&field(left, width, top, &[(x, text)]));
    }
    // 一个靠右的栏位里两个对象
    stream.push_str(&field(
        200.0,
        92.0,
        420.0,
        &[(247.0, "USD"), (266.6, "419.42")],
    ));
    // 没有栏位框的字（只有页边的剪切）
    stream.push_str("BT\n1 0 0 1 100 -500 Tm\n/F1 8.2 Tf\n(Total due 100) Tj\nET\nQ\n");
    raw_pdf(612.0, 792.0, 0, &stream, &[HELVETICA])
}

/// 第 `page` 页上层级是 `z` 的对象。
fn object_at(session: &mut Session<'_>, page: usize, z: usize) -> ObjectId {
    session.objects(page).unwrap()[z].id
}

/// 一个对象里看得见的字：（字，原点 x，进距框的右边），按字的先后。
fn glyphs(session: &mut Session<'_>, page: usize, id: ObjectId) -> Vec<(char, f32, f32)> {
    let z = session
        .objects(page)
        .unwrap()
        .into_iter()
        .find(|object| object.id == id)
        .expect("对象还在")
        .z;
    let page = session.page(page).unwrap();
    let handle = page.object(z).unwrap().handle_id();
    let text = page.text().unwrap();
    (0..text.char_count())
        .filter(|&i| text.text_object_id(i) == Some(handle))
        .filter_map(|i| {
            let ch = char::from_u32(text.unicode(i)?).filter(|c| !c.is_whitespace())?;
            let (x, _) = text.char_origin(i)?;
            Some((ch, x as f32, text.loose_char_box(i)?.right))
        })
        .collect()
}

fn left_end(glyphs: &[(char, f32, f32)]) -> f32 {
    glyphs.first().expect("有字").1
}

fn right_end(glyphs: &[(char, f32, f32)]) -> f32 {
    glyphs.last().expect("有字").2
}

#[track_caller]
fn assert_near(actual: f32, expected: f32, tolerance: f32, what: &str) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}：{actual} 不是 {expected}"
    );
}

/// 两段字一一对应：同一个字、位置差不超过 0.02 pt。
#[track_caller]
fn assert_unmoved(actual: &[(char, f32, f32)], expected: &[(char, f32, f32)], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}");
    for (a, e) in actual.iter().zip(expected) {
        assert_eq!(a.0, e.0, "{what}");
        assert_near(a.1, e.1, 0.02, what);
    }
}

#[test]
fn a_padded_amount_stays_right_aligned_however_it_is_retyped() {
    with_pdf(form(), |lib, session| {
        let id = object_at(session, 0, AMOUNT);
        assert_eq!(
            line(session, id).text,
            " 419.42",
            "PDFium 把连续的空格并成一个"
        );
        let before = glyphs(session, 0, id);
        assert_near(right_end(&before), 586.95, 0.05, "原来的右端");
        // （打的字，开头、结尾有几个字原样没动）：只改数字、全选重输不带空格、多一位、少一位
        for (typed, head, tail) in [
            (" 419.90", 4, 0),
            ("999.99", 0, 0),
            (" 3419.42", 0, 6),
            (" 19.42", 0, 5),
        ] {
            edit_line(session, id, typed);
            assert_eq!(line(session, id).text, typed);
            let after = glyphs(session, 0, id);
            assert_near(right_end(&after), right_end(&before), 0.05, typed);
            assert_unmoved(&after[..head], &before[..head], typed);
            assert_unmoved(
                &after[after.len() - tail..],
                &before[before.len() - tail..],
                typed,
            );

            // 存盘重开：字和位置都还在
            let mut reopened = reopen(lib, session);
            let saved = object_at(&mut reopened, 0, AMOUNT);
            assert_eq!(line(&mut reopened, saved).text, typed, "重开之后读出来的字");
            assert_unmoved(&glyphs(&mut reopened, 0, saved), &after, "重开之后的位置");
            assert_eq!(reopened.check_fidelity(0).unwrap(), None, "重开之后还能改");

            session.undo().unwrap();
            assert_unmoved(&glyphs(session, 0, id), &before, "撤销之后");
        }
    });
}

#[test]
fn a_right_aligned_field_without_padding_keeps_its_right_end() {
    with_pdf(form(), |_, session| {
        let id = object_at(session, 0, PERCENT);
        let before = glyphs(session, 0, id);
        for typed in ["4.2%", "338.2%"] {
            edit_line(session, id, typed);
            assert_near(
                right_end(&glyphs(session, 0, id)),
                right_end(&before),
                0.05,
                typed,
            );
            session.undo().unwrap();
        }
    });
}

#[test]
fn a_centered_field_keeps_its_center() {
    with_pdf(form(), |_, session| {
        let id = object_at(session, 0, CENTERED);
        let center = |g: &[(char, f32, f32)]| (left_end(g) + right_end(g)) / 2.0;
        let before = center(&glyphs(session, 0, id));
        assert_near(before, 340.0, 0.1, "原来在框中间");
        for typed in ["9 CTN", "3098 CTNS"] {
            edit_line(session, id, typed);
            assert_eq!(line(session, id).text, typed);
            assert_near(center(&glyphs(session, 0, id)), before, 0.05, typed);
            session.undo().unwrap();
        }
    });
}

#[test]
fn left_aligned_text_and_text_without_a_box_keep_their_left_end() {
    with_pdf(form(), |_, session| {
        for (z, typed) in [(LEFT, "Widget parts v2"), (NO_BOX, "Total due 1000")] {
            let id = object_at(session, 0, z);
            let before = glyphs(session, 0, id);
            edit_line(session, id, typed);
            let after = glyphs(session, 0, id);
            assert_near(left_end(&after), left_end(&before), 0.02, typed);
            assert!(
                right_end(&after) > right_end(&before) + 4.0,
                "{typed}：往右长"
            );
        }
    });
}

/// 第一次改字以后 PDFium 写出来的内容里没有栏位框了，之后再改（同一个栏位、别的栏位）还认得出对齐。
#[test]
fn fields_stay_aligned_after_the_page_has_been_rewritten() {
    with_pdf(form(), |_, session| {
        let amount = object_at(session, 0, AMOUNT);
        let second = object_at(session, 0, SECOND_AMOUNT);
        let percent = object_at(session, 0, PERCENT);
        let right = [amount, second, percent].map(|id| right_end(&glyphs(session, 0, id)));

        edit_line(session, amount, " 3419.42");
        let page = session.page(0).unwrap();
        assert_eq!(
            page.object(AMOUNT)
                .unwrap()
                .clip_box(&mut pdfium_sys::ClipBoxes::default()),
            None,
            "栏位框读不到，只能从打开时的内容里找"
        );
        drop(page);
        for (id, typed, expected) in [
            (amount, " 83419.42", right[0]),
            (amount, "5.00", right[0]),
            (second, "99.50", right[1]),
            (percent, "100.0%", right[2]),
        ] {
            edit_line(session, id, typed);
            assert_near(right_end(&glyphs(session, 0, id)), expected, 0.05, typed);
        }
    });
}

#[test]
fn undo_redo_and_saving_keep_an_aligned_edit_in_place() {
    with_pdf(form(), |lib, session| {
        let id = object_at(session, 0, AMOUNT);
        settle(session);
        let snapshot = Snapshot::take(session);
        edit_line(session, id, " 3419.42");
        let edited = Snapshot::take(session);
        let placed = glyphs(session, 0, id);

        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        session.redo().unwrap();
        edited.assert_same(session, "重做之后", false);

        let mut reopened = reopen(lib, session);
        let saved = object_at(&mut reopened, 0, AMOUNT);
        assert_unmoved(&glyphs(&mut reopened, 0, saved), &placed, "重开之后");
        assert_eq!(reopened.check_fidelity(0).unwrap(), None, "重开之后还能改");
    });
}

/// 补位的空格在中间的（`Total:      419.42`，读出来并成一个）：只改后面的数字，前面的字和没改的数字都不动。
#[test]
fn characters_after_merged_spaces_do_not_move() {
    with_pdf(form(), |_, session| {
        let id = object_at(session, 0, TOTAL);
        assert_eq!(line(session, id).text, "Total: 419.42");
        let before = glyphs(session, 0, id);
        edit_line(session, id, "Total: 419.90");
        let after = glyphs(session, 0, id);
        // “Total:768.” 原样
        assert_unmoved(&after[..10], &before[..10], "没改的字");
        assert_near(right_end(&after), right_end(&before), 0.02, "同宽的数字");
    });
}

/// 两端对齐（`Tw`）拉开的词距：空格后面的空隙照样钉住，改行尾时前面的词不挪。
#[test]
fn justified_words_do_not_move_when_their_object_is_regenerated() {
    let stream = "BT /F1 10 Tf 10 Tw 1 0 0 1 20 50 Tm (Hello World Foo) Tj ET";
    with_pdf(one_font_pdf(COURIER, stream), |lib, session| {
        let id = object_at(session, 0, 0);
        let before = glyphs(session, 0, id);
        edit_line(session, id, "Hello World Foo!");
        assert_eq!(line(session, id).text, "Hello World Foo!");
        let after = glyphs(session, 0, id);
        assert_unmoved(&after[..before.len()], &before, "原来的字");
        assert_saved_line(lib, session, "Hello World Foo!", &["Hello World Foo!"]);
    });
}

/// 一个栏位里两个对象：改后面的数字，前面没碰到的对象往左让，右端不动。
#[test]
fn objects_before_the_change_move_over_in_a_right_aligned_field() {
    with_pdf(form(), |_, session| {
        let currency = object_at(session, 0, CURRENCY);
        let number = object_at(session, 0, NUMBER);
        assert_eq!(line(session, number).text, "USD 419.42");
        let (label, digits) = (glyphs(session, 0, currency), glyphs(session, 0, number));
        let digit = 0.556 * 8.2;

        settle(session);
        let snapshot = Snapshot::take(session);
        let outcome = edit_line(session, number, "USD 3419.42");
        assert_eq!(line(session, number).text, "USD 3419.42");
        assert_unmoved(&glyphs(session, 0, number), &digits, "原来的数字不动");
        let moved = glyphs(session, 0, currency);
        assert_near(
            left_end(&moved),
            left_end(&label) - digit,
            0.02,
            "前面的往左让",
        );
        // 新打的 1 在原来的数字左边
        let added = outcome.ids[1];
        assert_near(
            left_end(&glyphs(session, 0, added)),
            left_end(&digits) - digit,
            0.02,
            "新字",
        );
        let edited = Snapshot::take(session);

        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        session.redo().unwrap();
        edited.assert_same(session, "重做之后", false);
    });
}

/// 从别的文件插进来的页：栏位框从那份文件里找。
#[test]
fn inserted_pages_keep_their_alignment_too() {
    with_pdf(one_font_pdf(HELVETICA, ""), |_, session| {
        session
            .insert_document_pages(1, Arc::new(form()), None)
            .unwrap();
        let id = object_at(session, 1, AMOUNT);
        let before = glyphs(session, 1, id);
        edit_line(session, id, "3,419.42");
        assert_near(
            right_end(&glyphs(session, 1, id)),
            right_end(&before),
            0.05,
            "插进来的页",
        );
    });
}

// ---- 没有栏位框：按同一栏别的行认 ----

/// 照报关单下方的合计块拼：一个 `BT` 里用 `Td` 挪位置，左边一个小字的 `(OR)`，四个数各是一个对象、右端对齐（按进距算
/// 都在 579.78–579.79），第一个和最后一个带一个补位空格。没有栏位剪切，页边的剪切照旧。
fn totals() -> Vec<u8> {
    let stream = "1 0 0 1 0 792 cm\nq\n18 -774 576 756 re\nW\nn\nBT\n\
        1 0 0 1 258 -615.65 Tm\n/F1 6.95 Tf\n(OR) Tj\n\
        281.55 69.25 Td\n/F1 9.65 Tf\n( 8,601.82) Tj\n\
        21.45 -18 Td\n(0.00) Tj\n\
        -8.05 -24 Td\n( 65.29) Tj\n\
        -13.4 -24 Td\n( 8,650.96) Tj\nET\nQ\n";
    raw_pdf(612.0, 792.0, 0, stream, &[HELVETICA])
}

// 合计块上文字对象的层级
const ZERO: usize = 2;
const FEE: usize = 3;
const GRAND_TOTAL: usize = 4;

/// 改成 `typed` 以后右端没动。
#[track_caller]
fn retype_keeps_right_end(session: &mut Session<'_>, id: ObjectId, typed: &str) {
    let before = right_end(&glyphs(session, 0, id));
    edit_line(session, id, typed);
    assert_eq!(line(session, id).text, typed);
    assert_near(right_end(&glyphs(session, 0, id)), before, 0.05, typed);
}

/// 改成 `typed` 以后左端没动。
#[track_caller]
fn retype_keeps_left_end(session: &mut Session<'_>, id: ObjectId, typed: &str) {
    let before = left_end(&glyphs(session, 0, id));
    edit_line(session, id, typed);
    assert_eq!(line(session, id).text, typed);
    assert_near(left_end(&glyphs(session, 0, id)), before, 0.02, typed);
}

#[test]
fn a_total_without_a_column_box_stays_right_aligned_with_its_neighbours() {
    with_pdf(totals(), |lib, session| {
        let total = object_at(session, 0, GRAND_TOTAL);
        assert_eq!(line(session, total).text, " 8,650.96");
        assert_near(
            right_end(&glyphs(session, 0, total)),
            579.79,
            0.05,
            "原来的右端",
        );
        let fee = object_at(session, 0, FEE);
        let neighbour = glyphs(session, 0, fee);
        // 改长、改短、全选重输不带空格
        for typed in [" 38,650.96", " 50.96", "5000.00"] {
            retype_keeps_right_end(session, total, typed);
            session.undo().unwrap();
        }
        // 属性面板里改单个对象也一样
        let before = right_end(&glyphs(session, 0, total));
        session
            .set_text_scoped(total, " 38,650.96", TextScope::Object)
            .unwrap();
        assert_near(
            right_end(&glyphs(session, 0, total)),
            before,
            0.05,
            "单个对象",
        );
        session.undo().unwrap();

        settle(session);
        let snapshot = Snapshot::take(session);
        retype_keeps_right_end(session, total, " 38,650.96");
        assert_unmoved(&glyphs(session, 0, fee), &neighbour, "别的行不动");
        let edited = Snapshot::take(session);
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        session.redo().unwrap();
        edited.assert_same(session, "重做之后", false);
        assert_eq!(session.check_fidelity(0).unwrap(), None);

        // 改完一个以后再改另一个，还是靠右
        let zero = object_at(session, 0, ZERO);
        retype_keeps_right_end(session, zero, "1,250.00");
        retype_keeps_right_end(session, fee, " 3,065.29");

        // 存盘重开以后照样认得出
        let mut reopened = reopen(lib, session);
        let total = object_at(&mut reopened, 0, GRAND_TOTAL);
        retype_keeps_right_end(&mut reopened, total, " 338,650.96");
    });
}

/// 只有两行的一栏，两个数右端对齐、左端不同。
#[test]
fn two_rows_with_the_same_right_end_are_enough() {
    let stream = "BT /F1 9 Tf 1 0 0 1 172.48 70 Tm (419.42) Tj ET\n\
        BT /F1 9 Tf 1 0 0 1 164.97 56 Tm (3,264.20) Tj ET";
    with_pdf(one_font_pdf(HELVETICA, stream), |_, session| {
        for (z, typed) in [(0, "38,419.42"), (1, "7.50")] {
            let id = object_at(session, 0, z);
            assert_near(
                right_end(&glyphs(session, 0, id)),
                200.0,
                0.05,
                "原来的右端",
            );
            retype_keeps_right_end(session, id, typed);
            session.undo().unwrap();
        }
    });
}

/// Courier 10 pt（6 pt 一个字），几行 `(x, 字)`，从上往下、行距 14 pt。
fn lines_of(lines: &[(f32, &str)]) -> Vec<u8> {
    let mut stream = String::new();
    for (row, (x, text)) in lines.iter().enumerate() {
        let y = 80.0 - 14.0 * row as f32;
        stream.push_str(&format!("BT /F1 10 Tf 1 0 0 1 {x} {y} Tm ({text}) Tj ET\n"));
    }
    one_font_pdf(COURIER, &stream)
}

#[test]
fn a_left_aligned_paragraph_keeps_its_left_end() {
    // 第 1、4 行一样宽
    let text = [
        "Items shipped 12 cartons",
        "Gross weight 345 kg",
        "Net weight 300 kg total",
        "Packing list no 20261201",
        "Total 2 pallets",
    ];
    let page = lines_of(&text.map(|t| (20.0, t)));
    with_pdf(page, |_, session| {
        for (z, old) in text.iter().enumerate() {
            let id = object_at(session, 0, z);
            retype_keeps_left_end(session, id, &format!("{old} 9"));
            session.undo().unwrap();
        }
    });
}

/// 两端对齐、首行缩进：别的行右端都顶到栏边，和首行“只有右端一样”。
#[test]
fn an_indented_justified_paragraph_keeps_its_left_ends() {
    let full = "abcd efgh 1234 ijkl mnop 5678 qrstu";
    let text = [
        // 缩进 4 个字，右端和整行一样
        (44.0, "abcd efgh 1234 ijkl mnop 5678 q"),
        (20.0, full),
        (20.0, full),
        (20.0, full),
        (20.0, "abcd 90"),
    ];
    with_pdf(lines_of(&text), |_, session| {
        for (z, (_, old)) in text.iter().enumerate() {
            let id = object_at(session, 0, z);
            retype_keeps_left_end(session, id, &format!("{old}1"));
            session.undo().unwrap();
        }
    });
}

#[test]
fn a_line_with_nothing_to_compare_with_keeps_its_left_end() {
    with_pdf(lines_of(&[(20.0, "Total: 419.42")]), |_, session| {
        let id = object_at(session, 0, 0);
        retype_keeps_left_end(session, id, "Total: 38419.42");
    });
}

#[test]
fn three_centered_lines_keep_their_center() {
    // 中点都在 150
    let text = [(144.0, "12"), (135.0, "12345"), (129.0, "1234567")];
    let center = |g: &[(char, f32, f32)]| (left_end(g) + right_end(g)) / 2.0;
    with_pdf(lines_of(&text), |_, session| {
        let id = object_at(session, 0, 1);
        assert_near(center(&glyphs(session, 0, id)), 150.0, 0.05, "原来的中点");
        for typed in ["123456789", "1"] {
            edit_line(session, id, typed);
            assert_eq!(line(session, id).text, typed);
            assert_near(center(&glyphs(session, 0, id)), 150.0, 0.05, typed);
            session.undo().unwrap();
        }
    });
    // 只有两行（一票）认不出来
    with_pdf(lines_of(&text[..2]), |_, session| {
        let id = object_at(session, 0, 1);
        retype_keeps_left_end(session, id, "123456789");
    });
}

/// 改过的页存盘重开以后文件里没有栏位框了：按同一栏别的行认。
#[test]
fn a_column_stays_right_aligned_after_saving_and_reopening() {
    with_pdf(form(), |lib, session| {
        let amount = object_at(session, 0, AMOUNT);
        retype_keeps_right_end(session, amount, " 3,419.42");

        let mut reopened = reopen(lib, session);
        let second = object_at(&mut reopened, 0, SECOND_AMOUNT);
        assert_eq!(line(&mut reopened, second).text, " 3264.20");
        retype_keeps_right_end(&mut reopened, second, " 33,264.20");
        // 靠左的栏位照旧
        let left = object_at(&mut reopened, 0, LEFT);
        retype_keeps_left_end(&mut reopened, left, "Widget parts and spares");
        // 税率这一栏没有别的行：认不出来，按靠左（文件里确实没有栏位框了）
        let percent = object_at(&mut reopened, 0, PERCENT);
        retype_keeps_left_end(&mut reopened, percent, "338.2%");
    });
}
