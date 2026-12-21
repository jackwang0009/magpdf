//! 中英文混排的一行：两个对象（黑体子集加标准字体 Helvetica）、缺字时只换缺的那几个字、插入删除替换跨对象。

use magpdf_text::fontmatch::FontLibrary;

use super::support::*;
use crate::edit::{ObjectId, Session};

/// 一行：中文 `提单号`（黑体子集，Type0）接英文 `BL-0042`（Helvetica，不嵌入），字号 12，基线 y=50；
/// 中文占 20–56，英文从 62 起（隔着半个字宽，文件里没有空格字符）。
fn bill_of_lading() -> [Run; 2] {
    [
        Run::new("提单号", Face::Hei, 12.0, (20.0, 50.0)),
        Run::new("BL-0042", Face::Helvetica, 12.0, (62.0, 50.0)),
    ]
}

fn two_ids(session: &mut Session<'_>) -> [ObjectId; 2] {
    let ids = text_ids(session);
    assert_eq!(ids.len(), 2, "{ids:?}");
    [ids[0], ids[1]]
}

/// 这个对象用的字体名。做页面用的黑体一类的字体随机器不同（有黑体的是 SimHei，GitHub 的 Windows 机器上没有，用的是微软雅黑），
/// 所以“同一款字体”拿改字之前中文对象的字体比，不写死名字。
fn font_of(session: &mut Session<'_>, id: ObjectId) -> String {
    session.text_info(id).unwrap().font
}

#[test]
fn a_chinese_object_and_an_english_object_are_one_line() {
    with_runs(300.0, 100.0, &bill_of_lading(), |_, session| {
        let [zh, en] = two_ids(session);
        let read = line(session, en);
        assert_eq!(read.ids, [zh, en]);
        assert_eq!(read.text, "提单号 BL-0042");
        assert_eq!(read.blocked, None);
        let spans: Vec<(usize, usize)> = read.segments.iter().map(|s| (s.start, s.end)).collect();
        assert_eq!(spans, [(0, 3), (4, 11)]);
        assert!(
            read.segments[0].font.to_lowercase().contains("hei")
                || !read.segments[0].font.is_empty()
        );
        assert_eq!(read.segments[1].font, "Helvetica");
    });
}

#[track_caller]
fn close(actual: f32, expected: f32, what: &str) {
    assert!(
        (actual - expected).abs() < 0.05,
        "{what}：{actual} 不是 {expected}"
    );
}

/// 页面上一个对象的画面（放大 2 倍）在它的包围盒里的像素是否和 `before` 里一样。
fn untouched_in(
    session: &mut Session<'_>,
    id: ObjectId,
    before: &pdfium_sys::Bitmap,
    page_height: f32,
) -> bool {
    let b = bounds_of(session, id);
    let area = pixels_of(page_height, 2.0, (b.left, b.bottom, b.right, b.top));
    same_in(before, &render(session, 2.0), area)
}

/// 页面字体名对应的系统字体写一段字有多宽（pt）。读不到（机器上没有这款）就是 `None`。
fn face_width(font_name: &str, text: &str, size: f32) -> Option<f32> {
    let lib = FontLibrary::shared();
    let candidate = lib.candidates.iter().find(|c| c.name == font_name)?;
    let face = lib.face(candidate).ok()?;
    let mut total = 0.0;
    for ch in text.chars() {
        total += f32::from(face.advance_1000(face.glyph_for_char(ch)?));
    }
    Some(total / 1000.0 * size)
}

/// 改英文：中文那个对象一个像素都没变，英文重新生成，编号、位置都不变，还是第 1 级。
#[test]
fn editing_the_english_part_leaves_the_chinese_part_untouched() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let before = render(session, 2.0);
        let zh_matrix = matrix_of(session, zh);
        let outcome = edit_line(session, en, "提单号 BL-0099");
        assert_eq!((outcome.tier, outcome.font_replaced), (1, false));
        assert_eq!(outcome.ids, [zh, en]);
        assert!(outcome.substituted.is_empty() && outcome.substitute_font.is_none());
        assert_eq!(outcome.font, "Helvetica");
        assert_eq!(
            object_texts(session),
            [(zh, "提单号".to_owned()), (en, "BL-0099".to_owned())]
        );
        assert_eq!(matrix_of(session, zh), zh_matrix, "中文对象没动");
        assert!(
            untouched_in(session, zh, &before, 100.0),
            "中文对象的画面变了"
        );
        close(matrix_of(session, en).e, 62.0, "英文的左边");
        assert_saved_line(lib, session, "提单号 BL-0099", &["BL-0099", "提单号"]);
    });
}

/// 缺的中文字：子集里没有“货”，用同一款字体的整字体补（第 2 级，不算换字体），英文对象不动。
#[test]
fn a_missing_chinese_character_is_added_from_the_same_font() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let before = render(session, 2.0);
        let en_matrix = matrix_of(session, en);
        let zh_font = font_of(session, zh);
        let outcome = edit_line(session, zh, "提货号 BL-0042");
        assert_eq!(
            (outcome.tier, outcome.font_replaced),
            (2, false),
            "{outcome:?}"
        );
        assert!(outcome.substituted.is_empty(), "{outcome:?}");
        assert_eq!(outcome.ids, [zh, en]);
        assert_eq!(
            object_texts(session),
            [(zh, "提货号".to_owned()), (en, "BL-0042".to_owned())]
        );
        assert_eq!(font_of(session, zh), zh_font);
        assert_eq!(matrix_of(session, en), en_matrix, "宽度没变，英文对象不动");
        assert!(
            untouched_in(session, en, &before, 100.0),
            "英文对象的画面变了"
        );
        assert_saved_line(
            lib,
            session,
            "提货号 BL-0042",
            &["提货号", "货号", "BL-0042"],
        );
    });
}

/// 英文后面打中文：英文字体里没有，同一行里中文对象的字体有：这几个字单独成一个新对象（紧跟在英文对象上面、
/// 接在英文后面），用中文那款字体，提示用了什么字；英文对象一个像素都没动。
#[test]
fn chinese_typed_after_english_is_a_new_object_in_the_chinese_font() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        settle(session);
        let snapshot = Snapshot::take(session);
        let before = render(session, 2.0);
        let en_matrix = matrix_of(session, en);
        let zh_font = font_of(session, zh);
        let outcome = edit_line(session, en, "提单号 BL-0042上海");
        assert_eq!(outcome.tier, 3);
        assert!(outcome.font_replaced);
        assert_eq!(outcome.substituted, ['上', '海']);
        assert_eq!(outcome.substitute_font.as_deref(), Some(zh_font.as_str()));
        assert_eq!(outcome.ids.len(), 3);
        assert_eq!(&outcome.ids[..2], &[zh, en]);
        let added = outcome.ids[2];
        // 新对象紧跟在英文对象上面
        let order: Vec<ObjectId> = all_objects(session).into_iter().map(|o| o.id).collect();
        assert_eq!(order, [zh, en, added]);
        assert_eq!(session.text_info(added).unwrap().text, "上海");
        assert_eq!(font_of(session, added), zh_font);
        // 接在英文后面：英文的右边（62 + “BL-0042” 的宽）
        let en_right = 62.0 + 12.0 * 3780.0 / 1000.0;
        close(matrix_of(session, added).e, en_right, "新对象的左边");
        assert_eq!(matrix_of(session, en), en_matrix);
        assert!(
            untouched_in(session, en, &before, 100.0),
            "英文对象的画面变了"
        );
        assert_eq!(line(session, zh).ids, [zh, en, added]);
        assert_saved_line(
            lib,
            session,
            "提单号 BL-0042上海",
            &["BL-0042上海", "上海", "号 BL"],
        );
        // 撤销：新对象没了，别的原样
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        session.redo().unwrap();
        assert_eq!(session.text_info(added).unwrap().text, "上海");
    });
}

/// 中文后面打英文：中文字体的整字体里有英文字母，用它（第 2 级，不换字体）；新字另成一个对象夹在中间，
/// 英文对象平移整整一个新对象那么宽。
#[test]
fn english_typed_into_a_chinese_run_uses_the_chinese_font() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let zh_font = font_of(session, zh);
        let Some(typed) = face_width(&zh_font, "MagPDF ", 12.0) else {
            return skip(&format!("系统字体里找不到 {zh_font}"));
        };
        let before = render(session, 2.0);
        let outcome = edit_line(session, zh, "提单号 MagPDF BL-0042");
        assert_eq!(
            (outcome.tier, outcome.font_replaced),
            (2, false),
            "{outcome:?}"
        );
        assert!(outcome.substituted.is_empty(), "{outcome:?}");
        assert_eq!(outcome.ids.len(), 3);
        let added = outcome.ids[1];
        assert_eq!((outcome.ids[0], outcome.ids[2]), (zh, en));
        // 层级：新对象紧跟在它跟着的中文对象上面，英文对象还在最上面
        let order: Vec<ObjectId> = all_objects(session).into_iter().map(|o| o.id).collect();
        assert_eq!(order, [zh, added, en]);
        assert_eq!(session.text_info(added).unwrap().text, "MagPDF ");
        assert_eq!(session.text_info(zh).unwrap().text, "提单号");
        close(
            matrix_of(session, added).e,
            62.0,
            "新对象从原来英文的位置开始",
        );
        close(
            matrix_of(session, en).e,
            62.0 + typed,
            "英文对象平移新字的宽",
        );
        assert!(
            untouched_in(session, zh, &before, 100.0),
            "中文对象的画面变了"
        );
        assert_saved_line(
            lib,
            session,
            "提单号 MagPDF BL-0042",
            &["MagPDF BL-0042", "号 MagPDF"],
        );
    });
}

/// 往中文后面紧挨着打英文（没有空格）：连成中文对象的一部分。
#[test]
fn english_typed_right_after_chinese_joins_the_chinese_object() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let zh_font = font_of(session, zh);
        let Some(typed) = face_width(&zh_font, "MagPDF", 12.0) else {
            return skip(&format!("系统字体里找不到 {zh_font}"));
        };
        let outcome = edit_line(session, zh, "提单号MagPDF BL-0042");
        assert_eq!(outcome.ids, [zh, en], "{outcome:?}");
        assert_eq!(session.text_info(zh).unwrap().text, "提单号MagPDF");
        close(
            matrix_of(session, en).e,
            62.0 + typed,
            "英文对象平移新字的宽",
        );
        assert_saved_line(
            lib,
            session,
            "提单号MagPDF BL-0042",
            &["号MagPDF", "MagPDF BL-0042"],
        );
    });
}

/// 删第一个汉字：中文对象留下后面两个字，左边不动，英文对象左移一个字宽。
#[test]
fn deleting_the_first_chinese_character_pulls_the_english_object_left() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let outcome = edit_line(session, zh, "单号 BL-0042");
        assert_eq!(outcome.ids, [zh, en]);
        assert_eq!(session.text_info(zh).unwrap().text, "单号");
        close(matrix_of(session, zh).e, 20.0, "中文的左边不动");
        close(matrix_of(session, en).e, 50.0, "英文左移一个字宽（12）");
        assert_saved_line(lib, session, "单号 BL-0042", &["单号", "号 BL-0042"]);
    });
}

/// 在边界上替换：从中文的最后一个字替换到英文的第一个字，中间补出来的空格也被换掉了（新文字里是真的空格）。
#[test]
fn a_replacement_across_the_boundary_regenerates_both_objects() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let outcome = edit_line(session, zh, "提单字 QL-0042");
        assert_eq!(outcome.ids, [zh, en], "{outcome:?}");
        assert_eq!(session.text_info(zh).unwrap().text, "提单字 Q");
        assert_eq!(session.text_info(en).unwrap().text, "L-0042");
        assert_eq!(line(session, en).text, "提单字 QL-0042");
        assert_saved_line(lib, session, "提单字 QL-0042", &["提单字 QL-0042", "字 Q"]);
    });
}

/// 全角标点：加在中文后面，和中文连成一个对象；换掉补出来的空格也行。
#[test]
fn full_width_punctuation_stays_with_the_chinese() {
    with_runs(300.0, 100.0, &bill_of_lading(), |lib, session| {
        let [zh, en] = two_ids(session);
        let outcome = edit_line(session, zh, "提单号： BL-0042");
        assert_eq!(outcome.ids, [zh, en], "{outcome:?}");
        assert_eq!(session.text_info(zh).unwrap().text, "提单号：");
        close(
            matrix_of(session, en).e,
            62.0 + 12.0,
            "英文对象右移一个全角字",
        );
        assert_saved_line(
            lib,
            session,
            "提单号： BL-0042",
            &["提单号：", "：BL", "BL-0042"],
        );

        // 把原来的空格换成全角冒号：中文后面紧跟英文
        let outcome = edit_line(session, zh, "提单号：BL-0042");
        assert_eq!(outcome.ids, [zh, en], "{outcome:?}");
        assert_eq!(session.text_info(zh).unwrap().text, "提单号：");
        close(matrix_of(session, en).e, 68.0, "英文紧跟在全角冒号后面");
        assert_saved_line(lib, session, "提单号：BL-0042", &["提单号：BL-0042"]);
    });
}

/// 一行三个对象：中文、英文、中文。
fn three_parts() -> [Run; 3] {
    [
        Run::new("提单号", Face::Hei, 12.0, (20.0, 50.0)),
        Run::new("BL-0042", Face::Helvetica, 12.0, (62.0, 50.0)),
        // 英文 BL-0042 宽 12 × 3.78 = 45.36，右边 107.36，隔 6 pt
        Run::new("上海仓", Face::Hei, 12.0, (113.4, 50.0)),
    ]
}

/// 替换跨三个对象：中间的英文对象一个字都不剩，删掉；两头的重新生成；新字跟着第一个被换的字（提单号）。
#[test]
fn a_replacement_across_three_objects_deletes_the_emptied_one() {
    with_runs(300.0, 100.0, &three_parts(), |lib, session| {
        let ids = text_ids(session);
        let [zh1, en, zh2] = [ids[0], ids[1], ids[2]];
        assert_eq!(line(session, en).text, "提单号 BL-0042 上海仓");
        settle(session);
        let snapshot = Snapshot::take(session);
        let outcome = edit_line(session, en, "提单 X 海仓");
        assert_eq!(outcome.ids, [zh1, zh2], "{outcome:?}");
        let order: Vec<ObjectId> = all_objects(session).into_iter().map(|o| o.id).collect();
        assert_eq!(order, [zh1, zh2], "英文对象删了");
        assert_eq!(session.text_info(zh1).unwrap().text, "提单 X ");
        assert_eq!(session.text_info(zh2).unwrap().text, "海仓");
        assert_eq!(line(session, zh1).text, "提单 X 海仓");
        assert_saved_line(lib, session, "提单 X 海仓", &["提单 X 海仓", "X 海"]);
        session.undo().unwrap();
        snapshot.assert_same(session, "撤销之后", false);
        assert_eq!(
            object_texts(session),
            [
                (zh1, "提单号".to_owned()),
                (en, "BL-0042".to_owned()),
                (zh2, "上海仓".to_owned())
            ]
        );
    });
}

/// 表格里相邻的两格：隔得远，不是一行。点一格，读到的只有它自己；改它，另一格一动不动。
#[test]
fn adjacent_table_cells_do_not_join() {
    let cells = [
        Run::new("Name", Face::Helvetica, 12.0, (20.0, 50.0)),
        Run::new("Qty", Face::Helvetica, 12.0, (150.0, 50.0)),
    ];
    with_runs(300.0, 100.0, &cells, |_, session| {
        let ids = text_ids(session);
        let [left, right] = [ids[0], ids[1]];
        assert_eq!(line(session, left).ids, [left]);
        assert_eq!(line(session, left).text, "Name");
        assert_eq!(line(session, right).ids, [right]);
        let before = matrix_of(session, right);
        let outcome = edit_line(session, left, "Names");
        assert_eq!(outcome.ids, [left]);
        assert_eq!(matrix_of(session, right), before, "另一格没动");
    });
}

/// 一次改好几处，每步撤销、重做都逐字节回到那一步的样子。页面上另有一个不动的标题：PDFium 重新生成内容流时，一条流里的
/// 对象要是全被换掉，这条流就没了，换回来的对象不再回到原来那条流里；有一个不动的对象留在原来那条流里，流的布局才稳。
#[test]
fn several_edits_undo_and_redo_one_by_one_exactly() {
    let mut runs = vec![Run::new("Invoice", Face::Helvetica, 14.0, (20.0, 80.0))];
    runs.extend(bill_of_lading());
    with_runs(300.0, 100.0, &runs, |_, session| {
        let ids = text_ids(session);
        let [zh, en] = [ids[1], ids[2]];
        settle(session);
        let start = Snapshot::take(session);
        edit_line(session, en, "提单号 BL-0099");
        let first = Snapshot::take(session);
        edit_line(session, zh, "提货号 BL-0099");
        let second = Snapshot::take(session);
        edit_line(session, en, "提货号 BL-0099上海");
        let third = Snapshot::take(session);

        session.undo().unwrap();
        second.assert_same(session, "撤销第三步", false);
        session.undo().unwrap();
        first.assert_same(session, "撤销第二步", false);
        session.undo().unwrap();
        start.assert_same(session, "撤销第一步", false);
        assert!(!session.can_undo());
        session.redo().unwrap();
        first.assert_same(session, "重做第一步", false);
        session.redo().unwrap();
        second.assert_same(session, "重做第二步", false);
        session.redo().unwrap();
        third.assert_same(session, "重做第三步", false);
        assert!(!session.can_redo());
    });
}

/// 一行中英文，沿 `dir` 走：中文 `提单号` 从 `origin` 起（12 号，三个字 36），英文 `BL-0042` 隔 6 在后面（`gap` 是中文起点到英文
/// 起点的距离 42）。
fn along(dir: Dir, origin: (f32, f32), zh: &'static str, en: &'static str, gap: f32) -> [Run; 2] {
    let (ux, uy) = dir.unit();
    [
        Run::new(zh, Face::Hei, 12.0, origin).facing(dir),
        Run::new(
            en,
            Face::Helvetica,
            12.0,
            (origin.0 + ux * gap, origin.1 + uy * gap),
        )
        .facing(dir),
    ]
}

/// 竖着走的、倒着走的中英文行：删第一个汉字，英文沿基线退一个字宽（12），不管走向；存盘重开之后读出来的行、复制出来的字
/// 和直接写成新文字的一份一样。
#[test]
fn a_mixed_line_edits_the_same_way_in_every_direction() {
    for (dir, origin) in [
        (Dir::Up, (150.0, 20.0)),
        (Dir::Left, (280.0, 150.0)),
        (Dir::Down, (150.0, 280.0)),
    ] {
        let (ux, uy) = dir.unit();
        with_runs(
            300.0,
            300.0,
            &along(dir, origin, "提单号", "BL-0042", 42.0),
            |lib, session| {
                let [zh, en] = two_ids(session);
                let read = line(session, en);
                assert_eq!(
                    (read.ids.as_slice(), read.text.as_str()),
                    (&[zh, en][..], "提单号 BL-0042"),
                    "{dir:?}"
                );
                let before = matrix_of(session, en);
                let outcome = edit_line(session, zh, "单号 BL-0042");
                assert_eq!(outcome.ids, [zh, en], "{dir:?}：{outcome:?}");
                assert_eq!(session.text_info(zh).unwrap().text, "单号", "{dir:?}");
                let after = matrix_of(session, en);
                close(
                    after.e,
                    before.e - 12.0 * ux,
                    &format!("{dir:?}：英文沿基线退一个字宽（x）"),
                );
                close(
                    after.f,
                    before.f - 12.0 * uy,
                    &format!("{dir:?}：英文沿基线退一个字宽（y）"),
                );
                assert_eq!(
                    (after.a, after.b, after.c, after.d),
                    (before.a, before.b, before.c, before.d),
                    "{dir:?}：方向不变"
                );
                let oracle = pdfium_pdf(
                    lib,
                    300.0,
                    300.0,
                    &along(dir, origin, "单号", "BL-0042", 30.0),
                );
                assert_saved_line_like(
                    lib,
                    session,
                    "单号 BL-0042",
                    &["BL-0042"],
                    oracle.as_deref(),
                );
            },
        );
    }
}

/// 宋体（子集）加 Times 或 Courier：缺的汉字用同一款宋体补上，英文照常；字体名、编号都不变。
#[test]
fn a_serif_line_behaves_like_the_sans_one() {
    for english in [Face::Times, Face::Courier] {
        let runs = [
            Run::new("提单号", Face::Song, 12.0, (20.0, 50.0)),
            Run::new("BL-0042", english, 12.0, (62.0, 50.0)),
        ];
        with_runs(300.0, 100.0, &runs, |lib, session| {
            let [zh, en] = two_ids(session);
            assert_eq!(line(session, zh).text, "提单号 BL-0042", "{english:?}");
            let outcome = edit_line(session, en, "提单号 BL-0043");
            assert_eq!(outcome.ids, [zh, en], "{english:?}");
            assert!(
                !outcome.font_replaced && outcome.substituted.is_empty(),
                "{english:?}：{outcome:?}"
            );
            // 缺的汉字：宋体子集里没有，用同一款宋体的完整字体补
            let outcome = edit_line(session, zh, "提单号码 BL-0043");
            assert_eq!(outcome.ids, [zh, en], "{english:?}：{outcome:?}");
            assert!(
                !outcome.font_replaced,
                "{english:?}：同一款字体补字不算换字体：{outcome:?}"
            );
            assert_eq!(
                session.text_info(zh).unwrap().text,
                "提单号码",
                "{english:?}"
            );
            assert_saved_line(
                lib,
                session,
                "提单号码 BL-0043",
                &["提单号码", "BL-0043", "码 BL"],
            );
        });
    }
}
