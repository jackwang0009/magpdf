//! 收子进程的标准错误（方案 13.4）：引擎、任务进程的日志写在标准错误上，主进程把它接成管道，起一个线程
//! 一行一行读，写进同一个日志文件（来源标“引擎”“任务进程”），并照样转到本进程的标准错误（控制台上看到的
//! 和以前一样）。
//!
//! 两条要紧的规矩：
//! - **读的一头不能卡**：管道写满子进程就停了。读线程只做读、解析、写日志文件；转到控制台交给另一个线程，
//!   中间隔着一个有上限的队列，控制台（终端被选中暂停、管道对面不读）堵住时丢掉要回显的行，不堵读线程；
//! - **主进程先死不碍事**：写不出去的错误都忽略，子进程那一头自己对付管道断了（`tracing` 的 `fmt` 层写失败
//!   不会崩）。

use std::io::{self, Read, Write};
use std::sync::OnceLock;
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread::{self, JoinHandle};

use tracing::Level;

use crate::layer::parse_file_only_line;
use crate::logfile::{self, Source};

/// 一行最多读多少字节；更长的截断（后面的丢到换行为止），免得一个没有换行的子进程把内存吃光。
pub const MAX_LINE_BYTES: usize = 16 * 1024;
/// 等着转到控制台的行最多排多少条。
const ECHO_QUEUE: usize = 2048;
/// 一行被截断时补在后面的说明。
const TRUNCATED: &str = "…（这一行太长，后面的丢掉了）";

/// 起一个线程读 `reader`（子进程的标准错误）直到它关掉（子进程退出）。`echo` 为真时每一行也转到本进程的标准错误。
pub fn spawn_relay<R: Read + Send + 'static>(
    reader: R,
    source: Source,
    echo: bool,
) -> io::Result<JoinHandle<()>> {
    thread::Builder::new()
        .name(format!("magpdf-relay-{}", source.label()))
        .spawn(move || relay_lines(reader, source, echo))
}

/// 读完整个 `reader`，一行一行处理。
fn relay_lines<R: Read>(reader: R, source: Source, echo: bool) {
    read_lines(reader, |line, truncated| {
        handle_line(line, truncated, source, echo);
    });
}

/// 读完整个 `reader`，每读到一行（不含换行符）调一次 `on_line`；超过 [`MAX_LINE_BYTES`] 的行只交前面这么多，
/// 第二个参数是“被截断了”。
fn read_lines<R: Read>(mut reader: R, mut on_line: impl FnMut(&[u8], bool)) {
    let mut chunk = [0u8; 8192];
    let mut line: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        let read = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            // 管道断了（子进程没了）
            Err(_) => break,
        };
        for &byte in &chunk[..read] {
            if byte == b'\n' {
                on_line(&line, truncated);
                line.clear();
                truncated = false;
            } else if line.len() < MAX_LINE_BYTES {
                line.push(byte);
            } else {
                truncated = true;
            }
        }
    }
    // 最后一行没有换行就断了
    if !line.is_empty() {
        on_line(&line, truncated);
    }
}

fn handle_line(line: &[u8], truncated: bool, source: Source, echo: bool) {
    let text = String::from_utf8_lossy(line);
    let text = text.trim_end_matches('\r');
    // 子进程“只进日志”的行（控制台那一路不要的 info 以上事件，见 `layer::ChildFileOnlyLayer`）：只写日志文件，
    // 不回显——控制台上看到的和以前一样
    if let Some((level, message)) = parse_file_only_line(text) {
        record_line(level, source, message, truncated);
        return;
    }
    if echo {
        echo_line(text, truncated);
    }
    let plain = strip_ansi(text);
    if plain.trim().is_empty() {
        return;
    }
    let (level, message) = match parse_tracing_line(&plain) {
        Some(parsed) => parsed,
        // 不是 `tracing` 写的行（Rust 运行时的“栈溢出”之类，第三方库直接打印的）：当成警告留下
        None => (Level::WARN, plain.trim()),
    };
    record_line(level, source, message, truncated);
}

/// 一行写进日志文件；被截断的行末尾补一句说明。
fn record_line(level: Level, source: Source, message: &str, truncated: bool) {
    if truncated {
        logfile::record(level, source, &format!("{message}{TRUNCATED}"));
    } else {
        logfile::record(level, source, message);
    }
}

/// 一行转到本进程的标准错误。排不进队列（控制台堵了）就丢掉这一行。
fn echo_line(text: &str, truncated: bool) {
    let mut bytes = Vec::with_capacity(text.len() + 2);
    bytes.extend_from_slice(text.as_bytes());
    if truncated {
        bytes.extend_from_slice(TRUNCATED.as_bytes());
    }
    bytes.push(b'\n');
    if let Some(sender) = echo_sender() {
        let _ = sender.try_send(bytes);
    }
}

/// 回显线程的入口，第一次要用时起线程。起不来就没有回显，日志文件不受影响。
fn echo_sender() -> Option<&'static SyncSender<Vec<u8>>> {
    static ECHO: OnceLock<Option<SyncSender<Vec<u8>>>> = OnceLock::new();
    ECHO.get_or_init(|| {
        let (sender, receiver) = sync_channel::<Vec<u8>>(ECHO_QUEUE);
        thread::Builder::new()
            .name("magpdf-relay-echo".to_owned())
            .spawn(move || {
                // 控制台没有（窗口程序没接终端）或者写不进去都不管
                while let Ok(bytes) = receiver.recv() {
                    let mut stderr = io::stderr().lock();
                    let _ = stderr.write_all(&bytes);
                    let _ = stderr.flush();
                }
            })
            .ok()
            .map(|_| sender)
    })
    .as_ref()
}

/// 去掉终端的颜色码（`ESC [ … m` 这一类）。
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            // 参数和中间字节，到 0x40–0x7E 的结束字节为止
            for next in chars.by_ref() {
                if ('\u{40}'..='\u{7e}').contains(&next) {
                    break;
                }
            }
        }
    }
    out
}

/// 认 `tracing_subscriber::fmt` 的默认格式：`<时间戳>Z <级别> <正文>`（去掉颜色码之后）。认不出来返回 `None`。
pub fn parse_tracing_line(line: &str) -> Option<(Level, &str)> {
    let line = line.trim_start();
    let (stamp, rest) = line.split_once(char::is_whitespace)?;
    let looks_like_time = stamp.len() >= 20
        && stamp.as_bytes().get(4) == Some(&b'-')
        && stamp.as_bytes().get(10) == Some(&b'T')
        && stamp.ends_with('Z');
    if !looks_like_time {
        return None;
    }
    let rest = rest.trim_start();
    let (word, message) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let level = match word {
        "TRACE" => Level::TRACE,
        "DEBUG" => Level::DEBUG,
        "INFO" => Level::INFO,
        "WARN" => Level::WARN,
        "ERROR" => Level::ERROR,
        _ => return None,
    };
    Some((level, message.trim_start()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracing_lines_are_understood_with_or_without_colours() {
        let plain = "2026-12-17T02:11:12.345678Z  INFO engine started pid=12";
        assert_eq!(
            parse_tracing_line(plain),
            Some((Level::INFO, "engine started pid=12"))
        );
        assert_eq!(
            parse_tracing_line("2026-12-17T02:11:12.345678Z ERROR 写管道失败"),
            Some((Level::ERROR, "写管道失败"))
        );
        assert_eq!(
            parse_tracing_line("2026-12-17T02:11:12.345678Z DEBUG x"),
            Some((Level::DEBUG, "x"))
        );
        let coloured =
            "\u{1b}[2m2026-12-17T02:11:12.345678Z\u{1b}[0m \u{1b}[33m WARN\u{1b}[0m 心跳失败";
        assert_eq!(
            parse_tracing_line(&strip_ansi(coloured)),
            Some((Level::WARN, "心跳失败"))
        );
    }

    #[test]
    fn other_lines_are_not_tracing_lines() {
        for text in [
            "thread 'main' has overflowed its stack",
            "fatal runtime error: stack overflow",
            "",
            "2026 INFO x",
            "2026-12-17T02:11:12Z FATAL x",
        ] {
            assert_eq!(parse_tracing_line(text), None, "{text}");
        }
    }

    #[test]
    fn ansi_sequences_are_stripped() {
        assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m text"), "red text");
        assert_eq!(strip_ansi("没有颜色"), "没有颜色");
        assert_eq!(strip_ansi("\u{1b}[1;32mA\u{1b}[0m"), "A");
    }

    /// 读完整个输入，收集每一行。
    fn split(input: &[u8]) -> Vec<(String, bool)> {
        let mut lines = Vec::new();
        read_lines(io::Cursor::new(input), |line, truncated| {
            lines.push((String::from_utf8_lossy(line).into_owned(), truncated));
        });
        lines
    }

    #[test]
    fn lines_are_split_and_long_ones_are_cut() {
        let mut input = b"a\nbb\r\n".to_vec();
        input.extend(std::iter::repeat_n(b'x', MAX_LINE_BYTES + 500));
        input.extend_from_slice(b"\n\nlast");
        let lines = split(&input);
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0], ("a".to_owned(), false));
        assert_eq!(lines[1], ("bb\r".to_owned(), false));
        assert_eq!(lines[2].0.len(), MAX_LINE_BYTES);
        assert!(lines[2].1);
        assert_eq!(lines[3], (String::new(), false));
        assert_eq!(lines[4], ("last".to_owned(), false));
    }

    #[test]
    fn invalid_utf8_does_not_stop_the_relay() {
        let lines = split(b"ok\n\xff\xfe bad\nafter\n");
        assert_eq!(lines.len(), 3);
        assert!(lines[1].0.contains('\u{fffd}'));
        assert_eq!(lines[2].0, "after");
    }

    /// 读线程读到管道断了就结束，不会卡住。
    #[test]
    fn the_relay_thread_ends_when_the_pipe_closes() {
        let data: &'static [u8] = "2026-12-17T02:11:12.345678Z  INFO 一行\n半行没有换行".as_bytes();
        let handle = spawn_relay(data, Source::Engine, false).unwrap();
        handle.join().unwrap();
    }
}
