//! 性能记录（不常跑）：一页 5000 个对象时列对象（`obj.list`）要多久。
//! `cargo test --release -p magpdf-engine -- --ignored grouping_perf --nocapture`。

use std::time::Instant;

use pdfium_sys::{Document, Library};

use crate::edit::{Session, ZOrder};

/// 页上几个对象。
const OBJECTS: usize = 5000;

/// 一页 `OBJECTS` 个对象：矩形、文字各占几种写法——不带标记、带 `/P <</MCID n>>`、带 `/MagPDF` 名字和锁、
/// 带 `/MagGroup`（每 50 个一组），正好每种五分之一。
pub(super) fn crowded_page() -> Vec<u8> {
    let mut content = String::new();
    for i in 0..OBJECTS {
        let (x, y) = ((i % 70) * 14, (i / 70) * 13);
        let rect = format!("0.2 0.4 0.6 rg {x} {y} 8 8 re f");
        let text = format!("BT /F1 6 Tf 0 g {x} {y} Td (ab) Tj ET");
        content.push_str(&match i % 5 {
            0 => format!("q {rect} Q\n"),
            1 => format!("q {text} Q\n"),
            2 => format!("/P <</MCID {i}>> BDC q {rect} Q EMC\n"),
            3 => format!("/MagPDF <</Name (n{i}) /Lock (1)>> BDC q {text} Q EMC\n"),
            _ => format!(
                "/MagGroup <</ID ({:08x}) /Name (g)>> BDC q {rect} Q EMC\n",
                i / 250
            ),
        });
    }
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1000 1000] /Resources << /Font << /F1 5 0 R >> >> \
         /Contents 4 0 R >>"
            .to_owned(),
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        ),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());
    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }
    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );
    out
}

/// 几次里的中位数（毫秒）。
pub(super) fn median_ms(runs: usize, mut f: impl FnMut()) -> f64 {
    let mut times: Vec<f64> = (0..runs)
        .map(|_| {
            let start = Instant::now();
            f();
            start.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(f64::total_cmp);
    times[times.len() / 2]
}

#[test]
#[ignore = "只记数，不当断言"]
fn grouping_perf_listing_a_crowded_page() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, crowded_page(), None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    let first = Instant::now();
    assert_eq!(session.objects(0).expect("列对象").len(), OBJECTS);
    let first = first.elapsed().as_secs_f64() * 1000.0;
    let listing = median_ms(21, || {
        session.objects(0).expect("列对象");
    });
    println!("{OBJECTS} 个对象：第一次列 {first:.1} ms，之后（中位数）{listing:.1} ms");
}

/// 做一次花的时间（毫秒）。
fn timed(f: impl FnOnce()) -> f64 {
    let start = Instant::now();
    f();
    start.elapsed().as_secs_f64() * 1000.0
}

#[test]
#[ignore = "只记数，不当断言"]
fn grouping_perf_locking_a_thousand_objects() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, crowded_page(), None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    let all = session.objects(0).expect("列对象");
    // 五种里的第一种：不带标记的矩形，正好 1000 个
    let ids: Vec<_> = all.iter().step_by(5).map(|object| object.id).collect();
    assert_eq!(ids.len(), 1000);
    // 第一次改原有对象要先过保真校验，单独记
    let fidelity = timed(|| {
        assert!(session.check_fidelity(0).expect("校验").is_none());
    });
    let lock = timed(|| {
        session.set_meta(&ids, None, Some(true)).expect("锁定");
    });
    assert!(session.objects(0).expect("列对象")[0].locked);
    let undo = timed(|| {
        session.undo().expect("撤销");
    });
    let group = timed(|| {
        session.group(&ids).expect("编组");
    });
    let ungroup = timed(|| {
        session.ungroup(&ids[..1]).expect("取消编组");
    });
    println!(
        "{OBJECTS} 个对象的页上改 1000 个：保真校验 {fidelity:.0} ms，锁定 {lock:.0} ms，撤销 {undo:.0} ms，\
         编组 {group:.0} ms，取消编组 {ungroup:.0} ms"
    );
}

#[test]
#[ignore = "只记数，不当断言"]
fn grouping_perf_regrouping_on_a_crowded_page() {
    let _guard = crate::pdfium_lock::lock();
    let lib = Library::init().expect("PDFium");
    let doc = Document::load_bytes(&lib, crowded_page(), None).expect("打开");
    let mut session = Session::from_document(&lib, doc);
    let all = session.objects(0).expect("列对象");
    let ids: Vec<_> = all.iter().step_by(5).map(|object| object.id).collect();
    assert!(session.check_fidelity(0).expect("校验").is_none());
    let (group, _) = session.group(&ids[..100]).expect("编组");
    let group = group.as_str();
    let relabel = timed(|| {
        let change = session.regroup(&ids[100..200], None, Some(group), 4900);
        change.expect("归属、层级一起改");
    });
    let single = timed(|| {
        let change = session.regroup(&ids[200..201], None, Some(group), 4999);
        change.expect("拖进一个");
    });
    let order = timed(|| {
        let change = session.regroup(&ids[..1], Some(group), Some(group), 2500);
        assert!(!change.expect("只调层级").pages.is_empty());
    });
    let undo = timed(|| {
        session.undo().expect("撤销");
    });
    // 对照：同一页上 `edit.zOrder` 挪一个
    let z_order = timed(|| {
        let change = session.reorder(&ids[300..301], ZOrder::Index(2500));
        change.expect("调层级");
    });
    println!(
        "{OBJECTS} 个对象的页上 edit.regroup：100 个拖进组并挪层级 {relabel:.0} ms，一个拖进组 {single:.0} ms，\
         只调层级 {order:.0} ms，撤销 {undo:.0} ms；对照 edit.zOrder 挪一个 {z_order:.0} ms"
    );
}
