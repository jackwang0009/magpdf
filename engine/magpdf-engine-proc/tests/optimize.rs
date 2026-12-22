//! 优化保存的任务进程（`--job`，`optimize`）：和主进程一样起进程、把任务写进标准输入，读回进度和结果，再看写出来的
//! 文件。优化、自检本身在 `magpdf-engine` 和 `magpdf-content` 里测。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("magpdf-optimize-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn stream(dict: &str, data: &[u8]) -> Vec<u8> {
    let mut out = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
    out.extend_from_slice(data);
    out.extend_from_slice(b"\nendstream");
    out
}

/// 两页，各摆一张内容一样、各写各的 64 × 64 灰度图（没压缩）。
fn write_pdf(path: &Path) {
    let pixels: Vec<u8> = (0..64u32 * 64).map(|i| (i % 64 * 4) as u8).collect();
    let image = stream(
        "/Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray \
         /BitsPerComponent 8",
        &pixels,
    );
    let content = stream("", b"q 90 0 0 90 5 5 cm /Im Do Q");
    let page = |image: u32| {
        format!(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 7 0 R \
             /Resources << /XObject << /Im {image} 0 R >> >> >>"
        )
        .into_bytes()
    };
    let objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
        page(5),
        page(6),
        image.clone(),
        image,
        content,
    ];
    let mut out = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    for (index, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    let size = objects.len() + 1;
    out.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
    for offset in offsets {
        out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
    );
    std::fs::write(path, out).unwrap();
}

/// 起一个任务进程做 `spec`，返回它写的每一行和退出码是不是 0。
fn run_job(spec: &Value) -> (Vec<Value>, bool) {
    let mut job = Command::new(env!("CARGO_BIN_EXE_magpdf-engine"))
        .arg("--job")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    writeln!(job.stdin.take().unwrap(), "{spec}").unwrap();
    let lines = BufReader::new(job.stdout.take().unwrap())
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    (lines, job.wait().unwrap().success())
}

/// 目录里的文件名，排好序。
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// 原来的同名文件换掉（“另存为”问过了），进度按页报，最后报大小；不留临时文件。
#[test]
fn the_job_writes_a_smaller_copy_and_reports_each_page() {
    let dir = temp_dir("done");
    let source = dir.join("source.pdf");
    write_pdf(&source);
    let file = dir.join("结果.pdf");
    std::fs::write(&file, b"old").unwrap();
    let (lines, success) = run_job(&json!({ "kind": "optimize", "source": source, "file": file }));
    assert!(success, "{lines:?}");
    let written = std::fs::read(&file).unwrap();
    assert!(written.starts_with(b"%PDF-1.7"));
    assert!(written.len() < std::fs::read(&source).unwrap().len() / 2);
    assert_eq!(
        lines,
        [
            json!({ "progress": { "done": 1, "total": 2 } }),
            json!({ "progress": { "done": 2, "total": 2 } }),
            json!({ "optimized": { "pages": 2, "bytes": written.len(), "fallback": false } }),
        ]
    );
    assert_eq!(names(&dir), ["source.pdf", "结果.pdf"]);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 做不成时原来的同名文件不动。
#[test]
fn a_job_that_fails_leaves_the_target_alone() {
    let dir = temp_dir("failed");
    let source = dir.join("source.pdf");
    std::fs::write(&source, b"not a pdf").unwrap();
    let file = dir.join("结果.pdf");
    std::fs::write(&file, b"old").unwrap();
    let (lines, success) = run_job(&json!({ "kind": "optimize", "source": source, "file": file }));
    assert!(!success, "{lines:?}");
    let message = lines.last().unwrap()["failed"]["message"].as_str().unwrap();
    assert!(message.starts_with("要优化的文件打不开"), "{message}");
    assert_eq!(std::fs::read(&file).unwrap(), b"old");
    assert_eq!(names(&dir), ["source.pdf", "结果.pdf"]);
    std::fs::remove_dir_all(&dir).unwrap();
}
