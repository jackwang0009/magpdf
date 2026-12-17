//! panic 钩子（方案 13.4）：日志里只写位置（文件:行）和调用栈，不写消息。
//!
//! panic 的消息会带数据：切字符串出错时会把整个字符串印出来，`unwrap` 一个带内容的错误也一样。这里的钩子
//! 根本不去碰消息（`PanicHookInfo` 的 `payload`），只取位置和调用栈。
//!
//! - 主进程：位置和调用栈写进日志文件，再交给原来的钩子，控制台上的输出和以前一样；
//! - 引擎、任务进程：位置和调用栈按 `tracing` 的格式写到标准错误，主进程那一头收进日志文件。
//!   不再交给原来的钩子（它会把消息印在标准错误上，主进程会把它收进日志）。

use std::backtrace::Backtrace;
use std::io::Write;
use std::panic::{self, AssertUnwindSafe, PanicHookInfo};

use tracing::Level;

use crate::clock;
use crate::logfile::{self, Source};

/// 最多写几层调用栈。
const MAX_FRAMES: usize = 30;

/// 钩子把位置和调用栈写到哪里。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanicOutput {
    /// 主进程：写进日志文件，并交给原来的钩子。
    MainProcess,
    /// 子进程：写到标准错误，不交给原来的钩子。
    Child,
}

/// 装上钩子。整个进程装一次，放在 `main` 的最前面。
pub fn install(output: PanicOutput) {
    let previous = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        // 钩子自己出了岔子（再 panic）会直接终止进程，包一层
        let _ = panic::catch_unwind(AssertUnwindSafe(|| report(info, output)));
        if output == PanicOutput::MainProcess {
            previous(info);
        }
    }));
}

fn report(info: &PanicHookInfo<'_>, output: PanicOutput) {
    let thread = std::thread::current();
    let location = info
        .location()
        .map(|location| (location.file(), location.line(), location.column()));
    let backtrace = Backtrace::force_capture().to_string();
    let lines = describe_panic(thread.name(), location, &backtrace);
    match output {
        PanicOutput::MainProcess => {
            for line in &lines {
                logfile::record(Level::ERROR, Source::Main, line);
            }
        }
        PanicOutput::Child => {
            let time = clock::tracing_stamp(time::OffsetDateTime::now_utc());
            let mut stderr = std::io::stderr().lock();
            for line in &lines {
                let _ = writeln!(stderr, "{time} ERROR {line}");
            }
            let _ = stderr.flush();
        }
    }
}

/// panic 记成哪几行：第一行是线程和位置，后面每层调用栈一行。消息不在里面。
pub fn describe_panic(
    thread: Option<&str>,
    location: Option<(&str, u32, u32)>,
    backtrace: &str,
) -> Vec<String> {
    let thread = thread.map_or_else(|| "未命名".to_owned(), clean_thread_name);
    let place = location.map_or_else(
        || "不知道".to_owned(),
        |(file, line, column)| format!("{}:{line}:{column}", base_name(file)),
    );
    let mut lines = vec![format!("panic：线程 {thread}，位置 {place}（消息不记）")];
    for (index, frame) in parse_backtrace(backtrace)
        .into_iter()
        .take(MAX_FRAMES)
        .enumerate()
    {
        match frame.location {
            Some(place) => lines.push(format!("调用栈 {index}：{} ({place})", frame.symbol)),
            None => lines.push(format!("调用栈 {index}：{}", frame.symbol)),
        }
    }
    lines
}

/// 线程名只留字母数字和几个符号，最长 32 个字符（线程名都是我们自己起的，这里只是不信任它）。
fn clean_thread_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
        .take(32)
        .collect()
}

/// 路径的最后一级：不要目录（目录里可能有编译机器上的用户名）。
fn base_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// 调用栈里的一层。
#[derive(Debug, PartialEq, Eq)]
struct Frame {
    symbol: String,
    /// 文件名:行:列（文件名不带目录）。
    location: Option<String>,
}

/// 读 `std::backtrace::Backtrace` 的文字：
/// ```text
///    0: 函数名
///              at 路径:行:列
/// ```
fn parse_backtrace(text: &str) -> Vec<Frame> {
    let mut frames: Vec<Frame> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if let Some((number, symbol)) = line.split_once(':')
            && !number.is_empty()
            && number.bytes().all(|b| b.is_ascii_digit())
        {
            frames.push(Frame {
                symbol: symbol.trim().to_owned(),
                location: None,
            });
        } else if let Some(place) = line.strip_prefix("at ")
            && let Some(frame) = frames.last_mut()
        {
            frame.location = Some(short_location(place));
        }
    }
    frames
}

/// `路径:行:列` 换成 `文件名:行:列`。
fn short_location(place: &str) -> String {
    let mut head = place;
    let mut numbers: Vec<&str> = Vec::new();
    for _ in 0..2 {
        match head.rfind(':') {
            Some(at)
                if at + 1 < head.len() && head[at + 1..].bytes().all(|b| b.is_ascii_digit()) =>
            {
                numbers.push(&head[at + 1..]);
                head = &head[..at];
            }
            _ => break,
        }
    }
    numbers.reverse();
    let mut short = base_name(head).to_owned();
    for number in numbers {
        short.push(':');
        short.push_str(number);
    }
    short
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "   0: std::backtrace::Backtrace::force_capture
             at /rustc/abc/library/std/src/backtrace.rs:331:9
   1: magpdf_engine_proc::server::handle
             at D:\\workspace\\magpdf\\engine\\magpdf-engine-proc\\src\\server.rs:411:17
   2: <unknown>
   3: std::rt::lang_start
";

    #[test]
    fn the_first_line_has_thread_and_place_but_no_message() {
        let lines = describe_panic(
            Some("pdfium"),
            Some((r"engine\magpdf-engine-proc\src\x.rs", 12, 5)),
            SAMPLE,
        );
        assert_eq!(lines[0], "panic：线程 pdfium，位置 x.rs:12:5（消息不记）");
    }

    #[test]
    fn frames_keep_the_symbol_and_the_file_name_only() {
        let lines = describe_panic(None, None, SAMPLE);
        assert_eq!(lines[0], "panic：线程 未命名，位置 不知道（消息不记）");
        assert_eq!(
            lines[1],
            "调用栈 0：std::backtrace::Backtrace::force_capture (backtrace.rs:331:9)"
        );
        assert_eq!(
            lines[2],
            "调用栈 1：magpdf_engine_proc::server::handle (server.rs:411:17)"
        );
        assert_eq!(lines[3], "调用栈 2：<unknown>");
        assert_eq!(lines[4], "调用栈 3：std::rt::lang_start");
        // 编译机器上的目录一个字也不留
        assert!(
            lines
                .iter()
                .all(|line| !line.contains("workspace") && !line.contains('\\'))
        );
    }

    #[test]
    fn a_long_stack_is_cut() {
        let text: String = (0..100)
            .map(|index| format!("  {index}: frame_{index}\n"))
            .collect();
        let lines = describe_panic(Some("t"), None, &text);
        assert_eq!(lines.len(), 1 + MAX_FRAMES);
    }

    #[test]
    fn thread_names_are_cleaned() {
        let lines = describe_panic(Some("名字 with space/和斜杠"), None, "");
        assert_eq!(lines[0], "panic：线程 withspace，位置 不知道（消息不记）");
    }

    #[test]
    fn locations_without_a_column_are_understood() {
        assert_eq!(short_location(r"C:\a\b\c.rs:12"), "c.rs:12");
        assert_eq!(short_location("/x/y/z.rs:1:2"), "z.rs:1:2");
        assert_eq!(short_location("z.rs"), "z.rs");
    }
}
