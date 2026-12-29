//! 模糊测试（方案 13.2 第 6 项，《测试计划》2.1）。
//!
//! PDFium 自己的 libFuzzer 目标由上游持续运行；这里覆盖的是我们自己解析不可信输入、生成 PDF 字节的代码：
//! 照 PDFium 移植的 PDF 读取层、内容流的对应与重写（生成器）、对象写出、保存，以及过滤器、组件参数、
//! 协议消息。默认链接的修补版 PDFium 的补丁只改内容流生成器，没有 `MAG_*` 扩展，所以没有它们的目标。
//!
//! 每个目标是一个 `fn(&[u8])`（[`targets`]），三种跑法共用：
//! - `cargo test -p magpdf-fuzz`：每个种子跑一遍，再按固定种子变异 1000 次，每次提交都跑；
//! - `cargo run -p magpdf-fuzz --profile fuzz -- <目标|all> --seconds N`：稳定版工具链上长时间跑（没有覆盖率引导）；
//! - `fuzz/`：cargo-fuzz 的工程，`cargo +nightly fuzz run <目标>` 用 libFuzzer 跑（有覆盖率引导）。
//!
//! 找到的输入存在 `tests/out/fuzz/<目标>/`。修好之后把它放进 `tests/fuzz/<目标>/`，以后每次都跑。

use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};

pub mod mutate;
pub mod seeds;
pub mod targets;

use mutate::Rng;

/// 一个输入最多多少字节（libFuzzer 那边用 `-max_len` 设同样的值）。
pub const MAX_INPUT: usize = 64 * 1024;

/// 一个目标。
#[derive(Debug, Clone, Copy)]
pub struct Target {
    pub name: &'static str,
    /// 入口：对任何输入都不能 panic。
    pub run: fn(&[u8]),
    /// 种子（不含 `tests/fuzz/<目标>/` 里的回归输入，见 [`seeds::all`]）。
    pub seeds: fn() -> Vec<Vec<u8>>,
}

pub const TARGETS: &[Target] = &[
    Target {
        name: "pdf_document",
        run: targets::pdf_document,
        seeds: seeds::pdf_files,
    },
    Target {
        name: "content_rewrite",
        run: targets::content_rewrite,
        seeds: seeds::content_streams,
    },
    Target {
        name: "pdf_object",
        run: targets::pdf_object,
        seeds: seeds::pdf_objects,
    },
    Target {
        name: "pdf_save",
        run: targets::pdf_save,
        seeds: seeds::pdf_files,
    },
    Target {
        name: "filters",
        run: targets::filters,
        seeds: seeds::filter_data,
    },
    Target {
        name: "component_params",
        run: targets::component_params,
        seeds: seeds::component_values,
    },
    Target {
        name: "ipc_message",
        run: targets::ipc_message,
        seeds: seeds::ipc_messages,
    },
    Target {
        name: "table_read",
        run: targets::table_read,
        seeds: seeds::table_files,
    },
];

pub fn target(name: &str) -> Option<&'static Target> {
    TARGETS.iter().find(|target| target.name == name)
}

/// 一个让目标 panic 的输入。
#[derive(Debug, Clone)]
pub struct Finding {
    pub target: &'static str,
    pub input: Vec<u8>,
    pub message: String,
}

/// 跑一个输入：panic 时给出 panic 的说明。
pub fn run_one(target: &Target, input: &[u8]) -> Result<(), String> {
    std::panic::catch_unwind(AssertUnwindSafe(|| (target.run)(input))).map_err(|payload| {
        payload
            .downcast_ref::<&str>()
            .map(|text| (*text).to_owned())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "（panic 的内容不是文字）".to_owned())
    })
}

/// 先把种子各跑一遍（`run_seeds`），再从种子变异出 `iterations` 个输入来跑。每个输入跑之前
/// `watch(Some(输入))`、跑完 `watch(None)`（看门狗用）；每找到一个问题就交给 `found`。返回跑了几次。
pub fn fuzz(
    target: &'static Target,
    seeds: &[Vec<u8>],
    rng: &mut Rng,
    iterations: u64,
    run_seeds: bool,
    watch: &dyn Fn(Option<&[u8]>),
    mut found: impl FnMut(Finding),
) -> u64 {
    let mut executions = 0;
    let mut check = |input: Vec<u8>| {
        watch(Some(&input));
        let outcome = run_one(target, &input);
        watch(None);
        if let Err(message) = outcome {
            found(Finding {
                target: target.name,
                input,
                message,
            });
        }
    };
    if run_seeds {
        for seed in seeds {
            check(seed.clone());
            executions += 1;
        }
    }
    if seeds.is_empty() {
        return executions;
    }
    for _ in 0..iterations {
        let base = &seeds[rng.below(seeds.len())];
        let other = &seeds[rng.below(seeds.len())];
        check(mutate::mutate(rng, base, other, MAX_INPUT));
        executions += 1;
    }
    executions
}

/// FNV-1a，给找到的输入起文件名。
pub fn fingerprint(bytes: &[u8]) -> String {
    let hash = bytes.iter().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

/// 仓库根目录。
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// 把找到的输入存进 `tests/out/fuzz/<目标>/<kind>-<指纹>`，旁边放一份说明。
pub fn save_finding(kind: &str, finding: &Finding) -> std::io::Result<PathBuf> {
    let dir = repo_root().join("tests/out/fuzz").join(finding.target);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{kind}-{}", fingerprint(&finding.input)));
    std::fs::write(&path, &finding.input)?;
    std::fs::write(path.with_extension("txt"), &finding.message)?;
    Ok(path)
}
