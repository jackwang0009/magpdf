//! 打印到文件的输出文件（Microsoft Print to PDF 这类打印机写的那个文件）：打印没做成之后的清理。
//!
//! 实测（Print to PDF）：任务还在做的时候输出文件不存在（原来有同名文件的话还是原来的内容）；任务进程被结束之后，
//! 系统的后台处理程序过 0.04–0.13 秒才把它建成一个空文件（原来有同名文件的话就是清空它），建好还拿着一小会儿，
//! 这期间删不掉；有一次观察到文件刚建出来、几毫秒后消失、再建出来。所以取消、失败之后不能看一眼就走，要盯一阵子，
//! 见 [`remove_empty_output`]。

use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

/// 打印没做成之后盯着输出文件多久。比实测的 0.13 秒宽松得多，机器忙的时候也够。
pub const CLEANUP_WINDOW: Duration = Duration::from_secs(5);
/// 多久看一次。
pub const CLEANUP_POLL: Duration = Duration::from_millis(100);
/// 删掉空文件之后，要看到这么长时间文件没有再冒出来才算完（冒出来就再删）。
pub const CLEANUP_QUIET: Duration = Duration::from_millis(500);

/// 打印没做成（取消、失败）之后清理输出文件：每隔 [`CLEANUP_POLL`] 看一次，是空文件就删；不在（还没建出来）、
/// 有内容（可能马上被清空）、删不掉（后台处理程序还拿着）的等下一次。删掉之后再盯 [`CLEANUP_QUIET`]，没再冒出来
/// 才返回。整个过程最多 [`CLEANUP_WINDOW`]，到时间了还没有空文件就算了。只删空文件，有内容的不动：任务没开始
/// 就失败的话，文件还是原来的内容。
///
/// 会睡眠，在异步代码里要放进阻塞线程。
pub fn remove_empty_output(path: &Path) {
    remove_empty_output_within(path, CLEANUP_WINDOW, CLEANUP_POLL, CLEANUP_QUIET);
}

/// [`remove_empty_output`]，盯多久、多久看一次、删掉之后要安静多久由调用方定（测试用短的）。
pub fn remove_empty_output_within(path: &Path, window: Duration, poll: Duration, quiet: Duration) {
    let deadline = Instant::now() + window;
    let mut removed_at: Option<Instant> = None;
    loop {
        let empty = fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == 0);
        if empty && fs::remove_file(path).is_ok() {
            removed_at = Some(Instant::now());
        }
        if removed_at.is_some_and(|at| at.elapsed() >= quiet) || Instant::now() >= deadline {
            return;
        }
        std::thread::sleep(poll);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::path::PathBuf;

    use super::*;

    const WINDOW: Duration = Duration::from_secs(3);
    const POLL: Duration = Duration::from_millis(10);
    const QUIET: Duration = Duration::from_millis(100);
    const SHORT: Duration = Duration::from_millis(150);

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("magpdf-output-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn an_empty_file_is_removed_and_returns_after_the_quiet_time() {
        let dir = scratch_dir("empty");
        let path = dir.join("empty.pdf");
        fs::write(&path, b"").unwrap();
        let started = Instant::now();
        remove_empty_output_within(&path, WINDOW, POLL, QUIET);
        assert!(!path.exists());
        assert!(started.elapsed() >= QUIET, "删掉之后要再盯一会儿");
        assert!(started.elapsed() < WINDOW, "不用等满时间窗");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn files_with_content_missing_files_and_directories_are_left_alone() {
        let dir = scratch_dir("content");
        let kept = dir.join("kept.pdf");
        fs::write(&kept, b"%PDF-1.7").unwrap();
        remove_empty_output_within(&kept, SHORT, POLL, QUIET);
        assert_eq!(fs::read(&kept).unwrap(), b"%PDF-1.7", "有内容的文件不能动");

        remove_empty_output_within(&dir.join("没有.pdf"), SHORT, POLL, QUIET);
        remove_empty_output_within(&dir, SHORT, POLL, QUIET);
        assert!(dir.is_dir(), "目录不能动");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_output_file_the_spooler_creates_late_is_still_removed() {
        let dir = scratch_dir("late");
        let path = dir.join("late.pdf");
        // 任务被结束之后后台处理程序才建出空文件：开始清理的时候文件还不存在
        let creator = {
            let path = path.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                fs::write(&path, b"").unwrap();
            })
        };
        remove_empty_output_within(&path, WINDOW, POLL, QUIET);
        creator.join().unwrap();
        assert!(!path.exists(), "晚一点才出现的空文件也要删掉");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_comes_back_after_being_removed_is_removed_again() {
        let dir = scratch_dir("again");
        let path = dir.join("again.pdf");
        fs::write(&path, b"").unwrap();
        // 删掉之后又冒出来（实测见过：建出来、几毫秒后消失、再建出来）
        let creator = {
            let path = path.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(60));
                fs::write(&path, b"").unwrap();
            })
        };
        remove_empty_output_within(&path, WINDOW, POLL, Duration::from_millis(300));
        creator.join().unwrap();
        assert!(!path.exists(), "再冒出来的空文件也要删掉");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_old_output_file_the_spooler_empties_late_is_removed_once_empty() {
        let dir = scratch_dir("old");
        let path = dir.join("old.pdf");
        fs::write(&path, b"%PDF-1.4 old").unwrap();
        // 开始清理时还是原来的内容，过一会儿被后台处理程序清空
        let emptier = {
            let path = path.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                fs::write(&path, b"").unwrap();
            })
        };
        remove_empty_output_within(&path, WINDOW, POLL, QUIET);
        emptier.join().unwrap();
        assert!(!path.exists(), "被清空之后要删掉");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn an_empty_file_still_held_by_the_spooler_is_removed_once_released() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = scratch_dir("held");
        let path = dir.join("held.pdf");
        fs::write(&path, b"").unwrap();
        // 打开时不允许别人删（没有 FILE_SHARE_DELETE），和后台处理程序拿着文件的情形一样
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .open(&path)
            .unwrap();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            drop(held);
        });
        remove_empty_output_within(&path, WINDOW, POLL, QUIET);
        releaser.join().unwrap();
        assert!(!path.exists(), "放手之后重试能删掉");
        let _ = fs::remove_dir_all(&dir);
    }
}
