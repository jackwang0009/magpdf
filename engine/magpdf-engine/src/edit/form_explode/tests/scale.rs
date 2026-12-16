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

        let (memory_before, memory_after) = MEMORY_MS.get();
        eprintln!(
            "A4 页、内容组里 {n} 个对象：页面保真校验 {} ms，拆开 {} ms（其中内存画面核对：拆之前渲染 {memory_before} ms，\
             拆之后核对 {memory_after} ms），撤销 {} ms，重做 {} ms",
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

/// 一个 A4 页上排成行的 `n` 个 4×4 的小东西，每个颜色不一样（RGB），内容流里 `draw(颜色, x, y)` 写一个。
fn many_things(n: usize, draw: impl Fn(&str, f32, f32) -> String) -> String {
    use std::fmt::Write as _;
    let mut content = String::new();
    for i in 0..n {
        let (r, g, b) = (
            (i % 7) as f32 / 7.0,
            (i % 5) as f32 / 5.0,
            (i % 3) as f32 / 3.0,
        );
        let color = format!("{r:.2} {g:.2} {b:.2} rg");
        let _ = writeln!(
            content,
            "{}",
            draw(
                &color,
                (i % 100) as f32 * 5.8,
                (i / 100) as f32 * 5.8 + 10.0
            )
        );
    }
    content
}

/// 被拒绝的大 Form 也不能花太久，文档不变。
///
/// 以前这里用的是 2000 个灰度对象：原版 PDFium 的生成器写不好灰度，所以被拒绝。默认链接的修补版把灰度写对了，
/// 这样的 Form 拆得开，所以换成修补版仍然拒绝的：透明组外面有透明度。它要在导出的副本上读出 Form 的字典和页面
/// 状态才看得出来（先把这一页导出一份、解析、对上 2000 个对象），是被拒绝的情形里花得最多的一种，最能看出被拒绝的
/// 大 Form 花多久；只在 Form 的字典和 Do 那一刻的透明度上做文章，不用真拆一遍。
#[test]
fn a_large_form_that_is_refused_leaves_the_document_alone() {
    let content = many_things(2000, |color, x, y| {
        format!("{color} {x:.1} {y:.1} 4 4 re f")
    });
    let sample = Sample::new(&content)
        .bbox("[0 0 595 842]")
        .with_media("[0 0 595 842]")
        .form_dict("/Group << /S /Transparency >>")
        .page_resources("/ExtGState << /GSa << /ca 0.5 /CA 0.5 >> >>")
        .content(&format!("{RGB} /GSa gs q 1 0 0 1 5 5 cm /Fm1 Do Q"));
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        assert_eq!(session.objects(0).unwrap().len(), 1);
        let snapshot = Snapshot::take(session, 0);
        let started = Instant::now();
        let error = session.explode_form(form).unwrap_err();
        eprintln!(
            "A4 页、透明组里 2000 个对象被拒绝：{} ms",
            started.elapsed().as_millis()
        );
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.contains("用了透明组")),
            "{error:?}"
        );
        snapshot.assert_unchanged(session, 0, "透明组里的大 Form 被拒绝");
    });
}

/// Form 里有 Type3 文字的大 Form：在读这个 Form 的对象时就拒绝，不导出副本、不试拆，所以最快；文档不变。
/// 不拒绝的话试拆会把 Type3 文字摘到页面上再生成内容流，页面的资源里没有 `/Font` 时 PDFium 崩溃（进程直接退出），
/// 见 `refusals` 里的 `a_form_with_type3_text_is_refused_instead_of_crashing_pdfium`。
#[test]
fn a_large_form_with_type3_text_is_refused_quickly() {
    let content = many_things(2000, |color, x, y| {
        format!("{color} BT /T3 4 Tf {x:.1} {y:.1} Td (a) Tj ET")
    });
    let sample = Sample::new(&content)
        .bbox("[0 0 595 842]")
        .with_media("[0 0 595 842]")
        .form_resources("/Font << /T3 6 0 R >>")
        .extra(refusals::type3_font())
        .content(&format!("{RGB} q 1 0 0 1 5 5 cm /Fm1 Do Q"));
    with_pdf(sample.pdf(), |_, session, _| {
        let form = forms(session, 0)[0];
        assert_eq!(session.objects(0).unwrap().len(), 1);
        let snapshot = Snapshot::take(session, 0);
        let started = Instant::now();
        let error = session.explode_form(form).unwrap_err();
        eprintln!(
            "A4 页、2000 个 Type3 文字对象被拒绝：{} ms",
            started.elapsed().as_millis()
        );
        assert!(
            matches!(&error, EditError::FormNotExplodable(message) if message.contains("Type3")),
            "{error:?}"
        );
        snapshot.assert_unchanged(session, 0, "Type3 文字的大 Form 被拒绝");
    });
}
