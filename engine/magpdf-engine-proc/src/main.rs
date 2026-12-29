//! 引擎进程可执行程序（方案 3.1、3.3；P0 计划 V06）。
//!
//! 由主进程启动，命令行参数：
//! ```text
//! magpdf-engine --pipe <管道名> --session <会话 ID>
//!              [--recovery <恢复文件路径>] [--slots <槽位数>]
//! magpdf-engine --job
//! ```
//! 带 `--job` 时是任务进程（[`job`]）：从标准输入读一个任务，做完就退出。
//!
//! 还有三个只在调试版里有的隐藏参数，给集成测试（`tests/crash_dump.rs`）用，发布版里没有：
//! `--crash-for-test [文字]` 装好崩溃转储后故意访问冲突一次，核对转储文件（崩溃前先把这段文字放在栈上和堆里，
//! 转储里不能有它）；
//! `--abort-for-test` 装好崩溃转储后 `abort` 一次（不经过异常过滤器），核对这种崩溃也不交给 Windows 错误报告；
//! `--panic-for-test <文字>` 带着这段文字 panic 一次，核对日志里只有位置和调用栈、没有这段文字。
//!
//! 结构：
//! - 主线程跑 tokio 运行时，负责管道通信：读帧、JSON 解码、派发、编码、写帧；
//! - PDFium 任务投递给一个专用线程（[`pdfium_thread`]），PDFium 忙时通信线程仍能应答 `session.ping`；
//! - 瓦片由 PDFium 线程渲染后写进命名共享内存（[`slots`] 记账），再发 `render.tileReady` 事件。
#![forbid(unsafe_code)]

mod bench;
mod export;
mod form_layers;
mod job;
mod method_permissions;
mod ocr;
mod ocr_cache;
mod optimize;
mod output_file;
mod pdfium_thread;
mod picture_out;
mod recovery;
mod region;
mod server;
mod slots;
mod table_cache;

use anyhow::{Context, Result};

use crate::server::EngineConfig;

/// 日志写到标准错误，主进程负责收集（方案 13.4）。控制台那一路默认只看 info 及以上（ONNX Runtime 自己的
/// info 日志除外），可用 `MAGPDF_LOG` 覆盖。主进程收着我们的标准错误时（它启动我们时设了 `MAGPDF_LOG_DIR`）再加一路“只进日志”：控制台
/// 不要的 info 以上事件也送出去，行首加标记，主进程只写日志文件、不回显。这样日志文件里固定有 info 以上，
/// 和 `MAGPDF_LOG` 无关，控制台上看到的又和以前一样。
///
/// 读表格的库 calamine（经 `log` 转过来的记录）一律不要：它的调试日志里有表格里的名称和公式，日志里不许出现表格
/// 的内容（《工程规范》第 4 节）。
fn init_tracing() {
    use tracing_subscriber::Layer;
    use tracing_subscriber::filter::{EnvFilter, LevelFilter, Targets};
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    // 默认 info 以上，但 ONNX Runtime 自己的 info 日志（内存池分配之类，一次识别几百行）不要
    let console_filter = || {
        let filter = EnvFilter::try_from_env("MAGPDF_LOG")
            .unwrap_or_else(|_| EnvFilter::new("info,ort=warn"));
        match "calamine=off".parse() {
            Ok(directive) => filter.add_directive(directive),
            Err(_) => filter,
        }
    };
    let console = tracing_subscriber::fmt::layer()
        .with_writer(std::io::stderr)
        .with_target(false)
        .with_filter(console_filter());
    let relayed = std::env::var_os(magpdf_diag::LOG_DIR_ENV)
        .is_some_and(|dir| !dir.is_empty())
        .then(|| {
            magpdf_diag::layer::ChildFileOnlyLayer::new(console_filter()).with_filter(
                Targets::new()
                    .with_default(LevelFilter::INFO)
                    .with_target("calamine", LevelFilter::OFF),
            )
        });
    tracing_subscriber::registry()
        .with(console)
        .with(relayed)
        .init();
}

fn main() -> Result<()> {
    init_tracing();

    let first = std::env::args().nth(1);
    let is_job = first.as_deref() == Some("--job");
    // panic 钩子（日志里只留位置和调用栈）和崩溃转储（方案 13.4）；主进程用 MAGPDF_LOG_DIR 告诉我们转储放哪儿
    magpdf_diag::install_child(if is_job {
        "magpdf-job"
    } else {
        "magpdf-engine"
    });
    #[cfg(all(debug_assertions, windows))]
    if first.as_deref() == Some("--crash-for-test") {
        let marker = std::env::args().nth(2).unwrap_or_default();
        magpdf_diag::crash::crash_for_test(&marker);
    }
    #[cfg(all(debug_assertions, windows))]
    if first.as_deref() == Some("--abort-for-test") {
        magpdf_diag::crash::abort_for_test();
    }
    #[cfg(debug_assertions)]
    if first.as_deref() == Some("--panic-for-test") {
        let text = std::env::args().nth(2).unwrap_or_default();
        panic!("{text}");
    }

    if is_job {
        std::process::exit(job::run()?);
    }
    let config = EngineConfig::from_args(std::env::args().skip(1))?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .context("创建 tokio 运行时失败")?;
    let code = runtime.block_on(server::run(config))?;
    std::process::exit(code);
}
