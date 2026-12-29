//! 每次提交都跑的一小段模糊测试：每个目标的种子（含 `tests/fuzz/<目标>/` 的回归输入）各跑一遍，
//! 再按固定种子变异 1000 次。次数用环境变量 `MAGPDF_FUZZ_ITERATIONS` 改。

use magpdf_fuzz::mutate::Rng;
use magpdf_fuzz::{TARGETS, Target, fuzz, save_finding, seeds};

fn iterations() -> u64 {
    std::env::var("MAGPDF_FUZZ_ITERATIONS")
        .ok()
        .and_then(|text| text.parse().ok())
        .unwrap_or(1000)
}

fn smoke(target: &'static Target) {
    let seeds = seeds::all(target);
    assert!(!seeds.is_empty(), "{} 没有种子", target.name);
    let mut findings = Vec::new();
    let executions = fuzz(
        target,
        &seeds,
        &mut Rng::new(0x6d61_6770_6466),
        iterations(),
        true,
        &|_| {},
        |finding| findings.push(finding),
    );
    assert!(executions >= seeds.len() as u64);
    let report: Vec<String> = findings
        .iter()
        .map(|finding| {
            let saved = save_finding("crash", finding)
                .map(|path| path.display().to_string())
                .unwrap_or_else(|error| format!("没存下来：{error}"));
            format!("{}（{saved}）", finding.message)
        })
        .collect();
    assert!(
        report.is_empty(),
        "{} 找到问题：\n{}",
        target.name,
        report.join("\n")
    );
}

#[test]
fn every_target_has_a_smoke_test() {
    let names: Vec<_> = TARGETS.iter().map(|target| target.name).collect();
    assert_eq!(
        names,
        [
            "pdf_document",
            "content_rewrite",
            "pdf_object",
            "pdf_save",
            "filters",
            "component_params",
            "ipc_message",
            "table_read"
        ]
    );
}

macro_rules! smoke_tests {
    ($($name:ident),* $(,)?) => {
        $(
            #[test]
            fn $name() {
                smoke(magpdf_fuzz::target(stringify!($name)).unwrap());
            }
        )*
    };
}

smoke_tests!(
    pdf_document,
    content_rewrite,
    pdf_object,
    pdf_save,
    filters,
    component_params,
    ipc_message,
    table_read,
);
