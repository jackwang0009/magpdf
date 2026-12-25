//! 打印到文件以后核对（Microsoft Print to PDF 这类打印机）。
//!
//! 任务进程报做完，只说明内容进了系统的打印队列：输出文件是系统的打印服务过一会儿才写的，而且它会丢任务（实测：
//! 转换服务刚启动时同时来两个任务，会丢掉其中一个，任务进程照样报做完，文件没有写出来）。所以打印到文件的任务做完
//! 之后先不发 `job.done`，盯着输出文件和打印队列，看到文件真的写出来了再发（[`OutputFile::wait`]）：
//! - PDF：开头是 `%PDF`、末尾 1 KB 里有 `%%EOF`，大小和改动时间 0.5 秒没再变；别的（`.prn`）：不是空的，1 秒没再
//!   变；
//! - 那个位置打印之前就有文件的，要和打印之前不一样（大小或改动时间变了）才算：打印服务写完之前旧文件原样留在那里，
//!   不能当成写好了；
//! - 队列里还有这个任务就一直等；队列里没有了（出错、删掉了、打完了还留着的也算没有了）、文件又有 5 秒没动还不对，
//!   算丢了。最多等 10 分钟。
//!
//! 判断（[`watch`]）不碰打印机：时间、队列、文件都从 [`Probe`] 来，测试换成假的。

use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

/// 多久看一次。
const POLL: Duration = Duration::from_millis(200);
/// PDF 这么久没再变才算写完。
const PDF_QUIET: Duration = Duration::from_millis(500);
/// 别的文件这么久没再变才算写完（它没有能认的结尾，多等一会儿）。
const PRN_QUIET: Duration = Duration::from_secs(1);
/// 队列里没有这个任务之后，文件这么久没动还不对就算丢了。
const GONE_GRACE: Duration = Duration::from_secs(5);
/// 最多等多久。
const TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// PDF 的结尾标记在末尾这么多字节里找。
const TAIL_BYTES: u64 = 1024;

/// 打印机写的是哪一种文件：决定怎样才算写完。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileKind {
    /// PDF（Microsoft Print to PDF）。
    Pdf,
    /// 打印机语言的 `.prn`。
    Prn,
}

impl FileKind {
    /// 大小、改动时间这么久没再变才算写完。
    fn quiet(self) -> Duration {
        match self {
            FileKind::Pdf => PDF_QUIET,
            FileKind::Prn => PRN_QUIET,
        }
    }
}

/// 文件的大小和改动时间：写过没有照它看。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified: Option<SystemTime>,
}

/// 现在的样子；不在（或者不是普通文件）是 `None`。
fn stamp_of(path: &Path) -> Option<Stamp> {
    let meta = fs::metadata(path).ok().filter(fs::Metadata::is_file)?;
    Some(Stamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

/// 内容看着写全了没有。打不开（打印服务正独占着）、读不了都算没有。
fn complete(path: &Path, kind: FileKind) -> bool {
    match kind {
        FileKind::Pdf => pdf_complete(path).unwrap_or(false),
        FileKind::Prn => fs::metadata(path).is_ok_and(|meta| meta.len() > 0),
    }
}

/// 开头是 `%PDF`，末尾 [`TAIL_BYTES`] 里有 `%%EOF`。
fn pdf_complete(path: &Path) -> io::Result<bool> {
    let mut file = File::open(path)?;
    let mut head = [0; 4];
    file.read_exact(&mut head)?;
    if &head != b"%PDF" {
        return Ok(false);
    }
    let len = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES)))?;
    let mut tail = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut tail)?;
    Ok(tail.windows(5).any(|bytes| bytes == b"%%EOF"))
}

/// 打印到文件的任务要写的那个文件。
#[derive(Debug, Clone)]
pub(crate) struct OutputFile {
    path: PathBuf,
    /// 打印机的名字，查打印队列用。
    printer: String,
    kind: FileKind,
    /// 打印开始之前那个位置原来的样子（没有文件是 `None`）。
    before: Option<Stamp>,
}

/// 核对的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// 写出来了。
    Written,
    /// 打印服务把任务丢了：队列里没有了，文件还不对。
    Lost,
    /// 等了 10 分钟还没写出来。
    TimedOut,
    /// 用户取消了，不等了（送出去的不管）。
    Cancelled,
}

impl OutputFile {
    /// 要在起任务进程之前调：记下那个位置现在的样子，打印服务之后写出来的要和它不一样。
    pub(crate) fn new(path: PathBuf, printer: String, kind: FileKind) -> Self {
        let before = stamp_of(&path);
        Self {
            path,
            printer,
            kind,
            before,
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// 盯到写出来、丢了、超时或者取消（见本模块开头）。`job` 是打印队列里的任务编号（`StartDoc` 的返回值），没有的
    /// 话查不了队列，只能等文件写好或者超时。会睡眠，在异步代码里要放进阻塞线程。
    pub(crate) fn wait(&self, job: Option<u32>, cancelled: &AtomicBool) -> Outcome {
        let mut probe = Spooler {
            output: self,
            job,
            started: Instant::now(),
            cancelled,
        };
        watch(&mut probe, self.kind, self.before)
    }

    /// 丢了的任务可能留下一个空文件（打印服务建了、没写内容）：删掉。打印之前就原样在那里的不动。
    pub(crate) fn remove_empty_leftover(&self) {
        let now = stamp_of(&self.path);
        if now != self.before && now.is_some_and(|stamp| stamp.len == 0) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// [`watch`] 看到的世界。
trait Probe {
    /// 从开始盯起过了多久。
    fn elapsed(&self) -> Duration;
    fn pause(&mut self, time: Duration);
    /// 打印队列里还有没有这个任务、还在做（见 [`job_queued`]）；查不了是 `None`。
    fn queued(&mut self) -> Option<bool>;
    /// 输出文件现在的样子。
    fn stamp(&mut self) -> Option<Stamp>;
    /// 输出文件的内容看着写全了没有。
    fn complete(&mut self) -> bool;
    fn cancelled(&self) -> bool;
}

/// 每隔 [`POLL`] 看一次，直到有结论（见本模块开头）。`before` 是打印之前那个位置原来的样子。
fn watch(probe: &mut impl Probe, kind: FileKind, before: Option<Stamp>) -> Outcome {
    // 上一次看到的样子，和它是什么时候变成这样的
    let mut seen = None;
    let mut since = Duration::ZERO;
    // 打印队列里从什么时候起没有这个任务了
    let mut gone_since: Option<Duration> = None;
    loop {
        if probe.cancelled() {
            return Outcome::Cancelled;
        }
        // 先看队列再看文件：看队列时任务已经不在了，随后看到的文件就是它最后写成的样子
        let queued = probe.queued();
        let stamp = probe.stamp();
        let now = probe.elapsed();
        if stamp != seen {
            seen = stamp;
            since = now;
        }
        let fresh = stamp.is_some() && stamp != before;
        // 安静下来了才打开看内容：打印服务正写着的时候不去碰它
        if fresh && now.saturating_sub(since) >= kind.quiet() && probe.complete() {
            return Outcome::Written;
        }
        gone_since = match queued {
            Some(false) => gone_since.or(Some(now)),
            _ => None,
        };
        // 队列里没有了以后，文件还在变的话接着等：还有人在写
        if gone_since.is_some_and(|gone| now.saturating_sub(gone.max(since)) >= GONE_GRACE) {
            return Outcome::Lost;
        }
        if now >= TIMEOUT {
            return Outcome::TimedOut;
        }
        probe.pause(POLL);
    }
}

/// 真的打印队列和文件。
struct Spooler<'a> {
    output: &'a OutputFile,
    job: Option<u32>,
    started: Instant,
    cancelled: &'a AtomicBool,
}

impl Probe for Spooler<'_> {
    fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    fn pause(&mut self, time: Duration) {
        std::thread::sleep(time);
    }

    fn queued(&mut self) -> Option<bool> {
        job_queued(&self.output.printer, self.job?)
    }

    fn stamp(&mut self) -> Option<Stamp> {
        stamp_of(&self.output.path)
    }

    fn complete(&mut self) -> bool {
        complete(&self.output.path, self.output.kind)
    }

    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// `printer` 的打印队列里第 `job` 号任务还在做没有。队列里没有了，或者还在但不会接着做了（[`still_working`]）的是
/// `Some(false)`；打印机打不开、别的错查不出来时是 `None`。
fn job_queued(printer: &str, job: u32) -> Option<bool> {
    job_status(printer, job).map(|status| status.is_some_and(still_working))
}

/// 这个状态（`JOB_INFO_1W.Status`）的任务，打印服务还会不会接着做。出了错的（处理失败的任务可能带着错误状态一直
/// 留在队列里）、正在删的、删掉了的、打完了的（打印机设成保留打印过的文档时还留在队列里）都不会再写文件。
fn still_working(status: u32) -> bool {
    use windows::Win32::Graphics::Printing::{
        JOB_STATUS_COMPLETE, JOB_STATUS_DELETED, JOB_STATUS_DELETING, JOB_STATUS_ERROR,
        JOB_STATUS_PRINTED,
    };

    let ended = JOB_STATUS_ERROR
        | JOB_STATUS_DELETING
        | JOB_STATUS_DELETED
        | JOB_STATUS_PRINTED
        | JOB_STATUS_COMPLETE;
    status & ended == 0
}

/// `printer` 的打印队列里第 `job` 号任务的状态。队列里没有这个任务是 `Some(None)`；查不出来是 `None`。
fn job_status(printer: &str, job: u32) -> Option<Option<u32>> {
    use windows::Win32::Graphics::Printing::{ClosePrinter, OpenPrinterW, PRINTER_HANDLE};
    use windows::core::PCWSTR;

    let name: Vec<u16> = printer.encode_utf16().chain(std::iter::once(0)).collect();
    let mut handle = PRINTER_HANDLE::default();
    // SAFETY: name 以 NUL 结尾，调用期间有效；handle 指向本地变量；不给默认设置。
    unsafe { OpenPrinterW(PCWSTR(name.as_ptr()), &mut handle, None) }.ok()?;
    let status = read_status(handle, job);
    // SAFETY: handle 是 OpenPrinterW 打开的，只在这里关一次。
    let _ = unsafe { ClosePrinter(handle) };
    status
}

/// [`job_status`] 在打开的打印机上读：先问 `JOB_INFO_1W` 连它的字符串要多大，再按 8 字节对齐给缓冲区读出来（结构体
/// 里有指针）。
fn read_status(
    handle: windows::Win32::Graphics::Printing::PRINTER_HANDLE,
    job: u32,
) -> Option<Option<u32>> {
    use windows::Win32::Foundation::{
        ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_PARAMETER, GetLastError,
    };
    use windows::Win32::Graphics::Printing::{GetJobW, JOB_INFO_1W};

    let mut needed = 0;
    // SAFETY: handle 是打开着的打印机；不给缓冲区（大小 0），只让它说要多大；needed 指向本地变量。
    let _ = unsafe { GetJobW(handle, job, 1, None, &mut needed) };
    // SAFETY: 没有参数，只读本线程的错误码；紧跟在 GetJobW 后面，中间没有别的系统调用。
    let error = unsafe { GetLastError() };
    // 不给缓冲区时：任务在的话报缓冲区不够，不在的话报参数不对
    if error == ERROR_INVALID_PARAMETER {
        return Some(None);
    }
    if error != ERROR_INSUFFICIENT_BUFFER {
        return None;
    }
    // 两次调用之间状态文字可能变长，多给一点
    let size = usize::try_from(needed).ok()?.max(size_of::<JOB_INFO_1W>()) + 512;
    let mut buffer = vec![0u64; size.div_ceil(8)];
    // SAFETY: buffer 是 buffer.len() * 8 个字节、按 8 对齐的可写内存；切片只在下面这次调用里用，期间不从别处碰它。
    let bytes = unsafe {
        std::slice::from_raw_parts_mut(buffer.as_mut_ptr().cast::<u8>(), buffer.len() * 8)
    };
    // SAFETY: handle 同上；bytes 是可写的缓冲区，大小随切片传进去；needed 指向本地变量。
    let found = unsafe { GetJobW(handle, job, 1, Some(bytes), &mut needed) };
    if !found.as_bool() {
        // SAFETY: 同上，紧跟在 GetJobW 后面。
        let error = unsafe { GetLastError() };
        return (error == ERROR_INVALID_PARAMETER).then_some(None);
    }
    // SAFETY: GetJobW 成功时缓冲区开头是一个 JOB_INFO_1W；缓冲区至少有它那么大、按 8 对齐（不小于它要的对齐）。
    let info = unsafe { &*buffer.as_ptr().cast::<JOB_INFO_1W>() };
    Some(Some(info.Status))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    const OLD: &[u8] = b"%PDF-1.4\nold\n%%EOF\n";
    const PARTIAL: &[u8] = b"%PDF-1.7\n1 0 obj\n<<";
    const DONE: &[u8] = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n";

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-print-output-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 假时间里的一个时刻对应的改动时间。
    fn at(time: Duration) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000) + time
    }

    fn put(path: &Path, bytes: &[u8], modified: SystemTime) {
        fs::write(path, bytes).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
    }

    fn ms(millis: u64) -> Duration {
        Duration::from_millis(millis)
    }

    /// 假的时间和打印队列，文件是真的（改动时间照假时间写）。
    struct Fake<Q: Fn(Duration) -> Option<bool>> {
        path: PathBuf,
        kind: FileKind,
        now: Duration,
        /// 到了时刻就写进文件，按时刻排好
        writes: Vec<(Duration, Vec<u8>)>,
        queued: Q,
        cancel_at: Option<Duration>,
        /// 看过几次内容
        reads: u32,
    }

    impl<Q: Fn(Duration) -> Option<bool>> Fake<Q> {
        fn new(path: PathBuf, writes: &[(u64, &[u8])], queued: Q) -> Self {
            Self {
                path,
                kind: FileKind::Pdf,
                now: Duration::ZERO,
                writes: writes
                    .iter()
                    .map(|(time, bytes)| (ms(*time), bytes.to_vec()))
                    .collect(),
                queued,
                cancel_at: None,
                reads: 0,
            }
        }

        /// 照 [`OutputFile::wait`] 的做法盯到有结论：返回结果和用了多久。
        fn run(&mut self) -> (Outcome, Duration) {
            let before = stamp_of(&self.path);
            self.apply();
            let kind = self.kind;
            let outcome = watch(self, kind, before);
            (outcome, self.now)
        }

        fn apply(&mut self) {
            while self
                .writes
                .first()
                .is_some_and(|(time, _)| *time <= self.now)
            {
                let (time, bytes) = self.writes.remove(0);
                put(&self.path, &bytes, at(time));
            }
        }
    }

    impl<Q: Fn(Duration) -> Option<bool>> Probe for Fake<Q> {
        fn elapsed(&self) -> Duration {
            self.now
        }

        fn pause(&mut self, time: Duration) {
            self.now += time;
            assert!(self.now <= TIMEOUT + time, "等过头了：{:?}", self.now);
            self.apply();
        }

        fn queued(&mut self) -> Option<bool> {
            (self.queued)(self.now)
        }

        fn stamp(&mut self) -> Option<Stamp> {
            stamp_of(&self.path)
        }

        fn complete(&mut self) -> bool {
            self.reads += 1;
            complete(&self.path, self.kind)
        }

        fn cancelled(&self) -> bool {
            self.cancel_at.is_some_and(|time| self.now >= time)
        }
    }

    /// 任务在队列里待到 `millis`。
    fn leaves_at(millis: u64) -> impl Fn(Duration) -> Option<bool> {
        move |now| Some(now < ms(millis))
    }

    #[test]
    fn the_new_file_counts_once_it_is_complete_and_quiet() {
        let dir = scratch("normal");
        let mut fake = Fake::new(
            dir.join("out.pdf"),
            &[(1000, b""), (1400, PARTIAL), (2000, DONE)],
            leaves_at(2200),
        );
        let (outcome, took) = fake.run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(2500) && took <= ms(2800), "{took:?}");
        assert_eq!(fake.reads, 1, "写着的时候不去读内容");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_stays_empty_or_never_appears_is_lost_after_the_grace() {
        let dir = scratch("empty");
        for writes in [&[(1000, &b""[..])][..], &[]] {
            let path = dir.join("out.pdf");
            let _ = fs::remove_file(&path);
            let (outcome, took) = Fake::new(path, writes, leaves_at(3000)).run();
            assert_eq!(outcome, Outcome::Lost);
            assert!(took >= ms(8000) && took <= ms(8400), "{took:?}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_old_file_is_not_mistaken_for_the_new_one() {
        let dir = scratch("old");
        let path = dir.join("out.pdf");
        // 原来就有一份写好的旧文件，打印服务把任务丢了
        put(&path, OLD, at(Duration::ZERO) - Duration::from_secs(3600));
        let (outcome, took) = Fake::new(path.clone(), &[], leaves_at(400)).run();
        assert_eq!(outcome, Outcome::Lost);
        assert!(took >= ms(5400), "{took:?}");
        assert_eq!(fs::read(&path).unwrap(), OLD, "旧文件不动");

        // 过一会儿换成一样大的新内容：改动时间变了，认得出来
        let mut new = OLD.to_vec();
        new[9..12].copy_from_slice(b"new");
        let mut fake = Fake::new(path, &[(3000, &new)], leaves_at(3200));
        let (outcome, took) = fake.run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(3500) && took <= ms(3800), "{took:?}");
        assert_eq!(fake.reads, 1, "旧文件不用读");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_half_written_file_is_not_enough() {
        let dir = scratch("half");
        let writes = [(1000, PARTIAL)];
        let (outcome, took) = Fake::new(dir.join("out.pdf"), &writes, leaves_at(2000)).run();
        assert_eq!(outcome, Outcome::Lost);
        assert!(took >= ms(7000) && took <= ms(7400), "{took:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_job_still_in_the_queue_is_waited_for() {
        let dir = scratch("queued");
        let path = dir.join("out.pdf");
        // 队列里排了 4 分钟才写
        let writes = [(240_000, DONE)];
        let (outcome, took) = Fake::new(path.clone(), &writes, leaves_at(240_200)).run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(240_500) && took <= ms(240_800), "{took:?}");
        // 文件写好了，任务还在队列里（比如设了“保留打印的文档”）：不用等它走
        fs::remove_file(&path).unwrap();
        let (outcome, took) = Fake::new(path, &[(600, DONE)], |_| Some(true)).run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(1100) && took <= ms(1400), "{took:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_still_growing_after_the_job_left_the_queue_is_not_lost() {
        let dir = scratch("growing");
        let longer: Vec<Vec<u8>> = (1..=5)
            .map(|n| [PARTIAL, &vec![b'x'; n * 100]].concat())
            .collect();
        let mut writes: Vec<(u64, &[u8])> = longer
            .iter()
            .zip((1..).map(|n| n * 3000))
            .map(|(bytes, time)| (time, bytes.as_slice()))
            .collect();
        writes.push((18_000, DONE));
        let (outcome, took) = Fake::new(dir.join("out.pdf"), &writes, leaves_at(200)).run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(18_500), "{took:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn waiting_stops_after_ten_minutes() {
        let dir = scratch("timeout");
        for queued in [Some(true), None] {
            // 查不了队列时不能当成丢了
            let (outcome, took) = Fake::new(dir.join("out.pdf"), &[], move |_| queued).run();
            assert_eq!(outcome, Outcome::TimedOut, "{queued:?}");
            assert!(took >= TIMEOUT && took <= TIMEOUT + POLL, "{took:?}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cancelling_stops_the_wait() {
        let dir = scratch("cancel");
        let mut fake = Fake::new(dir.join("out.pdf"), &[(5000, DONE)], |_| Some(true));
        fake.cancel_at = Some(ms(3000));
        let (outcome, took) = fake.run();
        assert_eq!(outcome, Outcome::Cancelled);
        assert!(took <= ms(3200), "{took:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_prn_file_only_needs_to_be_non_empty_and_quiet_for_a_second() {
        let dir = scratch("prn");
        let path = dir.join("out.prn");
        let mut fake = Fake::new(path.clone(), &[(1000, b"\x1b@label")], leaves_at(1200));
        fake.kind = FileKind::Prn;
        let (outcome, took) = fake.run();
        assert_eq!(outcome, Outcome::Written);
        assert!(took >= ms(2000) && took <= ms(2200), "{took:?}");
        fs::remove_file(&path).unwrap();
        let mut fake = Fake::new(path, &[(1000, b"")], leaves_at(1200));
        fake.kind = FileKind::Prn;
        assert_eq!(fake.run().0, Outcome::Lost);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_pdf_needs_its_header_and_an_end_marker_near_the_end() {
        let dir = scratch("content");
        let path = dir.join("out.pdf");
        let padded = |padding: usize| [DONE, &vec![b' '; padding]].concat();
        for (bytes, whole) in [
            (DONE.to_vec(), true),
            (padded(1000), true),
            (padded(1100), false),
            (PARTIAL.to_vec(), false),
            (b"%PD".to_vec(), false),
            (b"%!PS-Adobe-3.0\n%%EOF\n".to_vec(), false),
            (Vec::new(), false),
        ] {
            fs::write(&path, &bytes).unwrap();
            assert_eq!(complete(&path, FileKind::Pdf), whole, "{}", bytes.len());
        }
        assert!(!complete(&dir.join("没有.pdf"), FileKind::Pdf));
        assert!(!complete(&dir.join("没有.prn"), FileKind::Prn));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_an_empty_file_the_job_left_behind_is_removed() {
        let dir = scratch("leftover");
        let path = dir.join("out.pdf");
        let output =
            |path: &Path| OutputFile::new(path.to_path_buf(), "P".to_owned(), FileKind::Pdf);
        // 原来没有，丢了的任务留下一个空文件
        let lost = output(&path);
        fs::write(&path, b"").unwrap();
        lost.remove_empty_leftover();
        assert!(!path.exists());
        // 原来就是空的、没人动过：是用户的文件，不删
        put(&path, b"", at(Duration::ZERO));
        output(&path).remove_empty_leftover();
        assert!(path.exists());
        // 原来的内容被打印服务清空了：删掉
        put(&path, OLD, at(Duration::ZERO));
        let emptied = output(&path);
        put(&path, b"", at(ms(1000)));
        emptied.remove_empty_leftover();
        assert!(!path.exists());
        // 有内容的不动
        let written = output(&path);
        fs::write(&path, PARTIAL).unwrap();
        written.remove_empty_leftover();
        assert!(path.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_job_that_failed_or_already_printed_counts_as_gone() {
        use windows::Win32::Graphics::Printing::{
            JOB_STATUS_BLOCKED_DEVQ, JOB_STATUS_COMPLETE, JOB_STATUS_DELETED, JOB_STATUS_DELETING,
            JOB_STATUS_ERROR, JOB_STATUS_OFFLINE, JOB_STATUS_PAPEROUT, JOB_STATUS_PAUSED,
            JOB_STATUS_PRINTED, JOB_STATUS_PRINTING, JOB_STATUS_RESTART, JOB_STATUS_RETAINED,
            JOB_STATUS_SPOOLING, JOB_STATUS_USER_INTERVENTION,
        };
        for status in [
            0,
            JOB_STATUS_SPOOLING | JOB_STATUS_PRINTING,
            JOB_STATUS_PAUSED,
            JOB_STATUS_OFFLINE,
            JOB_STATUS_PAPEROUT,
            JOB_STATUS_BLOCKED_DEVQ,
            JOB_STATUS_USER_INTERVENTION,
            JOB_STATUS_RESTART,
            JOB_STATUS_RETAINED,
        ] {
            assert!(still_working(status), "{status:#x}");
        }
        for status in [
            JOB_STATUS_ERROR,
            JOB_STATUS_DELETING,
            JOB_STATUS_DELETED,
            JOB_STATUS_PRINTED,
            JOB_STATUS_COMPLETE,
        ] {
            assert!(!still_working(status), "{status:#x}");
            let printing = status | JOB_STATUS_PRINTING | JOB_STATUS_RETAINED;
            assert!(!still_working(printing), "{printing:#x}");
        }
    }

    /// 只读地问打印队列：没有这个编号的任务。机器上没有 Microsoft Print to PDF 就跳过。
    #[test]
    fn the_print_queue_is_asked_about_a_job_number() {
        if magpdf_print::win::printer_info("Microsoft Print to PDF").is_err() {
            eprintln!("这台机器没有 Microsoft Print to PDF，跳过");
            return;
        }
        assert_eq!(
            job_queued("Microsoft Print to PDF", u32::MAX - 7),
            Some(false)
        );
        assert_eq!(job_queued("没有这台打印机", 1), None);
    }
}
