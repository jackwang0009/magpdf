//! 日志文件（方案 13.4）：`%LOCALAPPDATA%\MagPDF\logs\magpdf-<年月日-时分秒>-<进程号>.log`，UTF-8，每次启动一个。
//!
//! - 文件里固定记 info 以上，和 `MAGPDF_LOG`（只管控制台）无关；
//! - 每行有时间、级别、来源（主进程、引擎、任务进程）；写进去之前先过一遍 [`Scrubber`]（路径、用户名、电脑名
//!   都换掉）；
//! - 单个文件最多 5 MB，写满后记一行“后面的不再记”，之后的不再写；
//! - 启动时只留最近的 10 个日志。
//!
//! 引擎和任务进程不自己写这个文件：它们的标准错误是主进程读的管道（[`crate::relay`]），一行一行收下来，
//! 经 [`record`] 写进同一个文件。

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use tracing::Level;

use crate::scrub::{self, Scrubber};

/// 单个日志文件最多多少字节。
pub const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
/// 启动时留几个日志（算上这一次新建的）。
pub const KEEP_LOGS: usize = 10;
/// 日志文件名的开头和结尾。
const LOG_PREFIX: &str = "magpdf-";
const LOG_SUFFIX: &str = ".log";
/// 写满之后记的最后一行。
pub const FULL_NOTICE: &str = "日志已经写满 5 MB，后面的不再记";

/// 这一行是哪个进程写的。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// 主进程。
    Main,
    /// 引擎进程。
    Engine,
    /// 任务进程（批量生成、拆分、打印）。
    Job,
}

impl Source {
    /// 写在每一行里的名字。
    pub fn label(self) -> &'static str {
        match self {
            Self::Main => "主进程",
            Self::Engine => "引擎",
            Self::Job => "任务进程",
        }
    }
}

#[derive(Debug)]
struct Inner {
    file: File,
    written: u64,
    full: bool,
}

/// 一个正在写的日志文件。
#[derive(Debug)]
pub struct LogFile {
    path: PathBuf,
    limit: u64,
    scrubber: &'static Scrubber,
    inner: Mutex<Inner>,
}

impl LogFile {
    /// 在 `dir` 里新建一个日志文件（目录不存在就建），并把更早的日志删到只剩最近的 [`KEEP_LOGS`] - 1 个。
    /// `limit` 是这个文件最多多少字节。
    pub fn create_in(dir: &Path, limit: u64, scrubber: &'static Scrubber) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        prune(dir, LOG_PREFIX, LOG_SUFFIX, KEEP_LOGS.saturating_sub(1));
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let pid = std::process::id();
        // 同一秒、同一个进程号只可能是进程号被复用得极快，加个序号就行
        for attempt in 0..100u32 {
            let name = if attempt == 0 {
                format!("{LOG_PREFIX}{stamp}-{pid}{LOG_SUFFIX}")
            } else {
                format!("{LOG_PREFIX}{stamp}-{pid}-{}{LOG_SUFFIX}", attempt + 1)
            };
            let path = dir.join(name);
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(file) => {
                    return Ok(Self {
                        path,
                        limit,
                        scrubber,
                        inner: Mutex::new(Inner {
                            file,
                            written: 0,
                            full: false,
                        }),
                    });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同一秒里建不出新的日志文件",
        ))
    }

    /// 这个日志文件的路径。
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 日志所在的目录。
    pub fn dir(&self) -> &Path {
        self.path.parent().unwrap_or_else(|| Path::new("."))
    }

    /// 记一条。info 以上才记（debug、trace 不写进文件）；多行的消息一行一条，每行都有时间、级别、来源。
    /// 写不进去（磁盘满、文件被删）不报错：日志不能拖垮程序。
    pub fn write(&self, level: Level, source: Source, message: &str) {
        if level > Level::INFO {
            return;
        }
        let message = self.scrubber.scrub(message);
        let time = chrono::Local::now()
            .format("%Y-%m-%d %H:%M:%S%.3f")
            .to_string();
        let mut text = String::with_capacity(message.len() + 48);
        for line in message.lines() {
            text.push_str(&header(&time, level, source));
            text.push_str(line);
            text.push('\n');
        }
        if text.is_empty() {
            return;
        }
        // 别的线程写日志时崩了留下的毒锁不碍事：日志文件还是好的
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if inner.full {
            return;
        }
        let size = u64::try_from(text.len()).unwrap_or(u64::MAX);
        if inner.written.saturating_add(size) > self.limit {
            inner.full = true;
            let notice = format!("{}{FULL_NOTICE}\n", header(&time, Level::WARN, source));
            let _ = inner.file.write_all(notice.as_bytes());
            return;
        }
        if inner.file.write_all(text.as_bytes()).is_ok() {
            inner.written += size;
        }
    }
}

/// 每一行的开头：时间、级别、来源。
fn header(time: &str, level: Level, source: Source) -> String {
    format!("{time} {:<5} [{}] ", level.as_str(), source.label())
}

/// 删掉 `dir` 里名字是 `prefix…suffix` 的文件，只留最近修改的 `keep` 个。返回删掉了几个。
/// 删不掉的（别的进程正开着）跳过。
pub fn prune(dir: &Path, prefix: &str, suffix: &str, keep: usize) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut found: Vec<(SystemTime, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if !(name.starts_with(prefix) && name.ends_with(suffix)) || !entry.path().is_file() {
                return None;
            }
            let modified = entry.metadata().and_then(|meta| meta.modified()).ok()?;
            Some((modified, name, entry.path()))
        })
        .collect();
    // 新的在前；时间相同的按名字，名字里有时间和进程号
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    found
        .into_iter()
        .skip(keep)
        .filter(|(_, _, path)| fs::remove_file(path).is_ok())
        .count()
}

static LOG_FILE: OnceLock<LogFile> = OnceLock::new();

/// 在 `dir` 里建这个进程的日志文件，之后 [`record`] 都写到它里面。只能建一次，再调用返回已经建好的那个。
pub fn init(dir: &Path) -> io::Result<&'static LogFile> {
    if let Some(existing) = LOG_FILE.get() {
        return Ok(existing);
    }
    let file = LogFile::create_in(dir, MAX_LOG_BYTES, scrub::global())?;
    Ok(LOG_FILE.get_or_init(|| file))
}

/// 这个进程的日志文件；还没建（或者建不出来）时是 `None`。
pub fn current() -> Option<&'static LogFile> {
    LOG_FILE.get()
}

/// 往这个进程的日志文件记一条；没有日志文件时什么也不做。
pub fn record(level: Level, source: Source, message: &str) {
    if let Some(file) = current() {
        file.write(level, source, message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个测试自己的临时目录，用完删掉。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "magpdf-diag-test-{name}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .map_or(0, |d| d.as_nanos())
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn leaked_scrubber() -> &'static Scrubber {
        Box::leak(Box::new(Scrubber::with_names(
            Some("zhangsan"),
            Some("JACK-PC"),
        )))
    }

    fn contents(file: &LogFile) -> String {
        fs::read_to_string(file.path()).unwrap()
    }

    #[test]
    fn each_line_has_time_level_and_source() {
        let dir = TempDir::new("lines");
        let file = LogFile::create_in(&dir.0, MAX_LOG_BYTES, leaked_scrubber()).unwrap();
        file.write(Level::INFO, Source::Main, "启动");
        file.write(Level::WARN, Source::Engine, "引擎说话");
        file.write(Level::ERROR, Source::Job, "第一行\n第二行");
        let text = contents(&file);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 4, "{text}");
        assert!(lines[0].ends_with("INFO  [主进程] 启动"), "{}", lines[0]);
        assert!(lines[1].ends_with("WARN  [引擎] 引擎说话"), "{}", lines[1]);
        assert!(
            lines[2].ends_with("ERROR [任务进程] 第一行"),
            "{}",
            lines[2]
        );
        assert!(
            lines[3].ends_with("ERROR [任务进程] 第二行"),
            "{}",
            lines[3]
        );
        // 时间在最前面：年-月-日 时:分:秒.毫秒
        let time = &lines[0][..23];
        assert_eq!(time.as_bytes()[4], b'-');
        assert_eq!(time.as_bytes()[13], b':');
        assert_eq!(time.as_bytes()[19], b'.');
    }

    #[test]
    fn only_info_and_above_reach_the_file() {
        let dir = TempDir::new("levels");
        let file = LogFile::create_in(&dir.0, MAX_LOG_BYTES, leaked_scrubber()).unwrap();
        file.write(Level::DEBUG, Source::Main, "调试信息");
        file.write(Level::TRACE, Source::Main, "跟踪信息");
        file.write(Level::INFO, Source::Main, "要记的");
        let text = contents(&file);
        assert!(
            !text.contains("调试信息") && !text.contains("跟踪信息"),
            "{text}"
        );
        assert!(text.contains("要记的"));
    }

    #[test]
    fn paths_and_names_are_scrubbed_before_they_are_written() {
        let dir = TempDir::new("scrub");
        let file = LogFile::create_in(&dir.0, MAX_LOG_BYTES, leaked_scrubber()).unwrap();
        file.write(
            Level::WARN,
            Source::Main,
            r"写 D:\客户甲\提单 1.pdf 失败，用户 zhangsan 在 JACK-PC",
        );
        let text = contents(&file);
        assert!(
            text.contains("写 <路径>.pdf 失败，用户 <用户名> 在 <电脑名>"),
            "{text}"
        );
        assert!(!text.contains("客户甲") && !text.contains("zhangsan") && !text.contains("JACK"));
    }

    #[test]
    fn a_full_file_says_so_once_and_stops() {
        let dir = TempDir::new("full");
        let file = LogFile::create_in(&dir.0, 400, leaked_scrubber()).unwrap();
        for index in 0..100 {
            file.write(
                Level::INFO,
                Source::Main,
                &format!("第 {index} 条日志，凑点长度"),
            );
        }
        let text = contents(&file);
        assert_eq!(text.matches(FULL_NOTICE).count(), 1, "{text}");
        assert!(text.trim_end().ends_with(FULL_NOTICE), "最后一行是说明");
        assert!(text.len() < 400 + 200, "{} 字节", text.len());
        // 满了之后再写也不增加
        let before = text.len();
        file.write(Level::ERROR, Source::Engine, "满了以后的");
        assert_eq!(contents(&file).len(), before);
    }

    #[test]
    fn only_the_newest_logs_are_kept() {
        let dir = TempDir::new("prune");
        for index in 0..15 {
            let path = dir.0.join(format!("magpdf-20260101-0000{index:02}-1.log"));
            fs::write(&path, "x").unwrap();
            let file = File::options().write(true).open(&path).unwrap();
            file.set_modified(
                SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + index * 10),
            )
            .unwrap();
        }
        // 别的文件不动
        fs::write(dir.0.join("别的.txt"), "x").unwrap();
        fs::write(dir.0.join("magpdf-engine-1.dmp"), "x").unwrap();
        let removed = prune(&dir.0, LOG_PREFIX, LOG_SUFFIX, 9);
        assert_eq!(removed, 6);
        let mut left: Vec<String> = fs::read_dir(&dir.0)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".log"))
            .collect();
        left.sort();
        assert_eq!(left.len(), 9);
        // 留下的是最新的 9 个
        assert_eq!(left[0], "magpdf-20260101-000006-1.log");
        assert!(dir.0.join("别的.txt").exists() && dir.0.join("magpdf-engine-1.dmp").exists());
    }

    #[test]
    fn creating_a_log_keeps_ten_in_total() {
        let dir = TempDir::new("create");
        for index in 0..12 {
            let path = dir.0.join(format!("magpdf-20250101-0000{index:02}-7.log"));
            fs::write(&path, "x").unwrap();
            let file = File::options().write(true).open(&path).unwrap();
            file.set_modified(
                SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000 + index * 10),
            )
            .unwrap();
        }
        let file = LogFile::create_in(&dir.0, MAX_LOG_BYTES, leaked_scrubber()).unwrap();
        let logs = fs::read_dir(&dir.0)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".log"))
            .count();
        assert_eq!(logs, KEEP_LOGS);
        assert!(file.path().exists());
        let name = file
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(
            name.starts_with("magpdf-") && name.ends_with(&format!("-{}.log", std::process::id())),
            "{name}"
        );
    }
}
