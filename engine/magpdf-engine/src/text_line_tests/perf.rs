//! 一页上很多对象时按整行改字要多久：`text.line` 读一行、一次改字（连带平移同一行里后面的对象）。
//!
//! 目标是改字到重画不到 150 ms（《方案》），这里只在 release 下量：`cargo test --release -p magpdf-engine --lib
//! text_line_tests::perf -- --ignored --nocapture`。不带 `--ignored` 的小规模版本在每次测试里跑一遍，查对不对。

use std::time::Instant;

use super::support::*;
use crate::edit::ObjectId;

/// `rows` 行，每行 `columns` 个词、一个词一个对象：Courier 8pt（4.8 pt 一个字），词 5 个字，词和词隔一个字宽。
fn crowded_page(rows: usize, columns: usize) -> Vec<u8> {
    let mut stream = String::new();
    for row in 0..rows {
        let y = 10.0 + 10.0 * row as f32;
        for column in 0..columns {
            let x = 10.0 + 28.8 * column as f32;
            stream.push_str(&format!(
                "BT /F1 8 Tf 1 0 0 1 {x} {y} Tm (w{:04}) Tj ET\n",
                row * columns + column
            ));
        }
    }
    raw_pdf(
        20.0 + 28.8 * columns as f32,
        20.0 + 10.0 * rows as f32,
        0,
        &stream,
        &[COURIER],
    )
}

fn timed<T>(f: impl FnOnce() -> T) -> (T, u128) {
    let start = Instant::now();
    let out = f();
    (out, start.elapsed().as_millis())
}

fn run(rows: usize, columns: usize, label: &str) {
    with_pdf(crowded_page(rows, columns), |_, session| {
        let ids: Vec<ObjectId> = text_ids(session);
        assert_eq!(ids.len(), rows * columns);
        // 中间一行里的一个词
        let row = rows / 2;
        let clicked = ids[row * columns + columns / 2];
        // 保真校验（渲染一遍、重新生成一遍内容流再比）每页只做一次，引擎在页面显示出来之后的空闲时就做了：
        // 单独量出来，不算进读行、改字的时间
        let (_, fidelity_ms) = timed(|| session.check_fidelity(0).unwrap());
        let (read, read_ms) = timed(|| line(session, clicked));
        assert_eq!(read.ids.len(), columns, "整行都读到");
        let words: Vec<String> = (0..columns)
            .map(|c| format!("w{:04}", row * columns + c))
            .collect();
        assert_eq!(read.text, words.join(" "));
        // 第一次读还要建这一页的文字页，再读一次是常见的情形
        let (_, reread_ms) = timed(|| line(session, clicked));

        // 改这一行中间的词：后面的一半对象平移
        let mut edited = words.clone();
        edited[columns / 2] = "w9999999".to_owned();
        let (outcome, first_ms) = timed(|| edit_line(session, clicked, &edited.join(" ")));
        assert_eq!(outcome.ids.len(), columns);
        // 页面已经改过一次，再改一次是常见的情形
        edited[columns / 2] = "w1".to_owned();
        let (_, second_ms) = timed(|| edit_line(session, clicked, &edited.join(" ")));
        let (_, undo_ms) = timed(|| session.undo().unwrap());
        eprintln!(
            "{label}：{rows}×{columns} = {} 个对象；保真校验 {fidelity_ms} ms；text.line 第一次 {read_ms} ms，再读 {reread_ms} ms；\
             改字 第一次 {first_ms} ms，第二次 {second_ms} ms；撤销 {undo_ms} ms",
            rows * columns
        );
    });
}

/// 小规模：对不对。
#[test]
fn a_crowded_page_reads_and_edits_right() {
    run(20, 10, "小规模");
}

/// 5000 个对象：量时间（release 下跑）。
#[test]
#[ignore = "量时间用，release 下跑"]
fn five_thousand_objects() {
    // 进程里第一次改字要建系统字体的索引（和属性面板改字一样，一次性的），所以先后各量一遍
    run(500, 10, "5000 个对象，一行 10 个词");
    run(100, 50, "5000 个对象，一行 50 个词");
}

/// 和界面测试（`apps/desktop/e2e/line-edit.mjs`）里那页一样：Helvetica 12 pt，一行 50 个词，词挨得很紧。
/// 换同样宽的字（数字一样宽）时，同一行里后面的对象一个也不用动，也不算改动：画布只重画被改的那个词那一小片，
/// 不是从它一直到行尾。
fn helvetica_page(rows: usize, columns: usize) -> Vec<u8> {
    let mut stream = String::new();
    for row in 0..rows {
        let y = 1470.0 - 14.0 * row as f64;
        for column in 0..columns {
            let x = 20.0 + 39.9 * column as f64;
            stream.push_str(&format!(
                "BT /F1 12 Tf 1 0 0 1 {x:.2} {y} Tm (w{:04}) Tj ET\n",
                row * columns + column
            ));
        }
    }
    raw_pdf(2000.0, 1500.0, 0, &stream, &[HELVETICA])
}

#[test]
fn a_same_width_edit_on_a_crowded_row_leaves_the_tail_alone() {
    let (rows, columns) = (100, 50);
    with_pdf(helvetica_page(rows, columns), |_, session| {
        let ids: Vec<ObjectId> = text_ids(session);
        let row = 50;
        let clicked = ids[row * columns + 25];
        let words: Vec<String> = (0..columns)
            .map(|c| format!("w{:04}", row * columns + c))
            .collect();
        let mut edited = words.clone();
        edited[25] = "w9999".to_owned();
        let tail_bounds: Vec<_> = (26..columns)
            .map(|c| bounds_of(session, ids[row * columns + c]))
            .collect();

        let (change, outcome) = session
            .set_text_scoped(clicked, &edited.join(" "), crate::edit::TextScope::Line)
            .expect("改得了");
        assert_eq!(outcome.ids.len(), columns);
        let page = &change.pages[0];
        assert_eq!(page.modified, [clicked], "{page:?}");
        let area = page.area.expect("改动的地方");
        assert!(
            area.right - area.left < 60.0,
            "只重画被改的这个词：{area:?}"
        );
        for (offset, before) in tail_bounds.iter().enumerate() {
            let after = bounds_of(session, ids[row * columns + 26 + offset]);
            assert_eq!(
                (after.left, after.bottom, after.right, after.top),
                (before.left, before.bottom, before.right, before.top),
                "后面的第 {offset} 个词没动"
            );
        }
    });
}

/// 100 个字的中文一行。
const HUNDRED: &str = "提单号收货人发货人通知方启运港目的港卸货港交货地船名航次集装箱号铅封号件数包装种类毛重体积品名\
                       唛头运费预付到付签发地点签发日期正本份数运输条款装运日期信用证号合同号发票号海关编码原产国目的国中转\
                       运单号";

/// 问一次要几毫秒：第一次，和之后 21 次（每次问的字都不一样）的中位数。
fn ask(
    session: &mut crate::edit::Session<'_>,
    id: ObjectId,
    text: impl Fn(usize) -> String,
) -> (f64, f64) {
    let mut one = |i: usize| {
        let text = text(i);
        let start = Instant::now();
        let check = session
            .check_text(id, &text, crate::edit::TextScope::Line)
            .expect("问得了");
        assert!(check.blocked.is_none(), "{:?}", check.blocked);
        start.elapsed().as_secs_f64() * 1000.0
    };
    let first = one(0);
    let mut rest: Vec<f64> = (1..22).map(&mut one).collect();
    rest.sort_by(f64::total_cmp);
    (first, rest[rest.len() / 2])
}

/// `from` 里从第 `at` 个字起的 `count` 个字。
fn window(from: &str, at: usize, count: usize) -> String {
    from.chars().cycle().skip(at).take(count).collect()
}

/// `text.checkText` 问一行 100 个字（《交互设计》3.2：停手 200 ms 后问一次）。
#[test]
#[ignore = "量时间用，release 下跑"]
fn checking_a_hundred_characters() {
    let line = "abcde fghij ".repeat(8) + "klmn";
    let stream = format!("BT /F1 8 Tf 1 0 0 1 20 50 Tm ({line}) Tj ET");
    for round in ["进程里第一份文档", "同一进程里再开一份"] {
        eprintln!("--- {round}");
        with_pdf(
            raw_pdf(600.0, 100.0, 0, &stream, &[COURIER]),
            |_, session| {
                let id = text_ids(session)[0];
                let (first, median) =
                    ask(session, id, |i| line.replace("klmn", &format!("k{i:03}")));
                eprintln!("Courier 100 字，不换字体：第一次 {first:.1} ms，之后 {median:.1} ms");
                let (first, median) = ask(session, id, |i| {
                    line.replace("klmn", &window("提单号码收货人发货通知方启运港目的", i, 4))
                });
                eprintln!(
                    "Courier 100 字里 4 个中文字（换字体）：第一次 {first:.1} ms，之后 {median:.1} ms"
                );
            },
        );
    }
    let run = Run::new(HUNDRED, Face::Hei, 6.0, (10.0, 50.0));
    with_runs(640.0, 100.0, &[run], |_, session| {
        let id = text_ids(session)[0];
        let (first, median) = ask(session, id, |i| window(HUNDRED, i + 1, 100));
        eprintln!("黑体子集 100 字，子集里都有：第一次 {first:.1} ms，之后 {median:.1} ms");
        let rest: String = HUNDRED.chars().skip(3).collect();
        let (first, median) = ask(session, id, |i| {
            window("柒拾捌玖佰仟万亿圆整角", i, 3) + &rest
        });
        eprintln!(
            "黑体子集 100 字里 3 个子集里没有的字：第一次 {first:.1} ms，之后 {median:.1} ms"
        );
    });
}
