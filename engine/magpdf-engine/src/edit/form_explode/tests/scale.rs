//! 规模：一个 A4 页上，Form 里有很多个对象时拆开要多久。计时用 `cargo test -p magpdf-engine --lib form_explode::tests::scale
//! -- --nocapture` 看（调试版比发布版慢得多，报告里两样都写）。

use std::time::Instant;

use super::*;

/// A4 一页，Form 里 `n` 个对象：页面保真校验、拆开（含试拆校验）、撤销、重做各花多久；拆开之后画面不变，存出来重开也不变。
fn time_explode(n: usize) {
    with_pdf(many_children(n), |lib, session, _| {
        let before = render(session, 0);
        assert!(ink(&before) > 0);
        let form = forms(session, 0)[0];

        let started = Instant::now();
        assert_eq!(session.check_fidelity(0).unwrap(), None);
        let fidelity = started.elapsed();

        let started = Instant::now();
        let (ids, _) = session.explode_form(form).expect("拆得开");
        let exploded = started.elapsed();
        assert_eq!(ids.len(), n);

        let started = Instant::now();
        session.undo().unwrap();
        let undone = started.elapsed();
        let started = Instant::now();
        session.redo().unwrap();
        let redone = started.elapsed();

        eprintln!(
            "A4 页、内容组里 {n} 个对象：页面保真校验 {} ms，拆开 {} ms，撤销 {} ms，重做 {} ms",
            fidelity.as_millis(),
            exploded.as_millis(),
            undone.as_millis(),
            redone.as_millis()
        );
        assert_eq!(session.objects(0).unwrap().len(), n);
        assert_same_picture(&before, &render(session, 0), &format!("{n} 个对象，内存里"));
        let started = Instant::now();
        check_saved(lib, session, 0, &before, &format!("{n} 个对象"));
        eprintln!(
            "  存出来（完整重写、增量保存各一次）重开、渲染比对 {} ms",
            started.elapsed().as_millis()
        );
    });
}

#[test]
fn timing_of_exploding_a_hundred_children() {
    time_explode(100);
}

#[test]
fn timing_of_exploding_a_thousand_children() {
    time_explode(1000);
}

/// 上限正好是 5000：拆得开，画面不变。
#[test]
fn the_largest_allowed_form_explodes() {
    time_explode(FORM_EXPLODE_MAX_OBJECTS);
}

/// 被拒绝的大 Form（灰度颜色）也不能花太久，文档不变。
#[test]
fn a_large_form_that_is_refused_leaves_the_document_alone() {
    use std::fmt::Write as _;
    let mut content = String::new();
    for i in 0..2000 {
        let _ = writeln!(
            content,
            "{:.2} g {:.1} {:.1} 4 4 re f",
            (i % 10) as f32 / 10.0,
            (i % 100) as f32 * 5.8,
            (i / 100) as f32 * 5.8 + 10.0
        );
    }
    let sample = Sample::new(&content)
        .bbox("[0 0 595 842]")
        .with_media("[0 0 595 842]")
        .content(&format!("{RGB} q 1 0 0 1 5 5 cm /Fm1 Do Q"));
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        let snapshot = Snapshot::take(session, 0);
        let started = Instant::now();
        let error = session.explode_form(form).unwrap_err();
        eprintln!(
            "A4 页、2000 个灰度对象被拒绝：{} ms",
            started.elapsed().as_millis()
        );
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.contains("用了灰度颜色")),
            "{error:?}"
        );
        snapshot.assert_unchanged(session, 0, "大 Form 被拒绝");
    });
}
