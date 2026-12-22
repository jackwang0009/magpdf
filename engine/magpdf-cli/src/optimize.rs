//! `magpdf-cli optimize <in> <out>`：和界面上的“优化保存”走同一套（完整重写、无损优化、逐页自检），报原文件、完整
//! 重写、优化后各多大。验收时拿它在测试文件库上跑。自检没通过时照样写出（没优化的那一份），退出码不是 0。

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use magpdf_engine::edit::Session;
use magpdf_engine::optimize::optimize_copy;
use magpdf_engine::save::{SaveError, write_replacing};
use pdfium_sys::Library;

#[derive(Debug, clap::Args)]
pub struct Args {
    /// 要优化的 PDF
    input: PathBuf,
    /// 写到哪个文件
    output: PathBuf,
    /// 以 JSON 输出
    #[arg(long)]
    json: bool,
}

/// 各多大、优化做了什么；大小都是字节。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    pages: u32,
    original: u64,
    full_save: usize,
    /// 优化出来的大小，不管用没用上。
    optimized: usize,
    written: usize,
    /// 自检没通过。
    fallback: bool,
    merged: usize,
    recompressed: usize,
    recompress_saved: usize,
    packed: usize,
    dropped: usize,
}

pub fn run(lib: &Library, args: &Args) -> Result<()> {
    let original = std::fs::metadata(&args.input)
        .with_context(|| format!("打开 {}", args.input.display()))?
        .len();
    let session = Session::open(lib, &args.input, None)
        .with_context(|| format!("打开 {}", args.input.display()))?;
    if session.document().is_encrypted() {
        bail!(SaveError::Encrypted);
    }
    let full = session.save_full().context("完整重写")?.bytes;
    let copy = optimize_copy(lib, Arc::clone(&full), |_, _| {})?;
    write_replacing(&args.output, &copy.bytes)
        .with_context(|| format!("写 {}", args.output.display()))?;
    let report = Report {
        pages: copy.pages,
        original,
        full_save: full.len(),
        optimized: copy.optimized,
        written: copy.bytes.len(),
        fallback: copy.fallback,
        merged: copy.stats.merged,
        recompressed: copy.stats.recompressed,
        recompress_saved: copy.stats.recompress_saved,
        packed: copy.stats.packed,
        dropped: copy.stats.dropped,
    };
    if args.json {
        println!("{}", serde_json::to_string(&report)?);
    } else {
        println!("页数：{}", report.pages);
        println!("原文件：{} 字节", report.original);
        println!("完整重写：{} 字节", report.full_save);
        println!("优化后：{} 字节", report.optimized);
        println!("写出：{} 字节", report.written);
        println!(
            "合并相同的流 {} 个，重新压缩 {} 个（省 {} 字节），装进对象流 {} 个，去掉对象 {} 个",
            report.merged,
            report.recompressed,
            report.recompress_saved,
            report.packed,
            report.dropped
        );
    }
    if report.fallback {
        bail!("自检没通过：优化出来的画面和原来不一样，写的是没优化的那一份");
    }
    Ok(())
}
