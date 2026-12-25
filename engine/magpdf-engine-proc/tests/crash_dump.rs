//! 崩溃转储和 panic 钩子（方案 13.4）：调试版引擎的隐藏参数让它真的崩一次，核对转储文件和日志，还有崩溃没有
//! 交给 Windows 错误报告（WER 的报告目录里不多出东西）。
//! 发布版里没有这三个参数，那边只核对它们被拒绝。
// 测试代码允许 unwrap/expect（《工程规范》4）；集成测试不在 #[cfg(test)] 下，需显式放开。
#![allow(clippy::unwrap_used, clippy::expect_used)]
#![cfg(windows)]
// 发布版里只有最后一项测试，核对转储的那些辅助函数只给调试版的测试用。
#![cfg_attr(not(debug_assertions), allow(dead_code))]

use std::collections::BTreeSet;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

/// 访问冲突（STATUS_ACCESS_VIOLATION）作为退出码。
const ACCESS_VIOLATION: i32 = 0xC000_0005_u32 as i32;
/// `abort` 的退出码（fastfail，STATUS_STACK_BUFFER_OVERRUN）。
const FAIL_FAST: i32 = 0xC000_0409_u32 as i32;
/// WER 的报告在崩溃后 1 秒内落盘，多等一会儿再看。
const WER_SETTLE: Duration = Duration::from_secs(3);
/// `CreateProcess` 的 `CREATE_DEFAULT_ERROR_MODE`：不继承本进程的错误模式。
const CREATE_DEFAULT_ERROR_MODE: u32 = 0x0400_0000;

/// 引擎用系统默认的错误模式启动：跑测试的环境要是已经关了错误报告，子进程继承下去，“没有交给 WER”就查不出来了。
fn engine() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_magpdf-engine"));
    command.creation_flags(CREATE_DEFAULT_ERROR_MODE);
    command
}

/// 这台电脑上 `magpdf-engine.exe` 的 WER 报告：`%ProgramData%` 和 `%LOCALAPPDATA%` 下 WER 的 `ReportArchive`、
/// `ReportQueue` 里名字带 `_magpdf-engine` 的目录（形如 `AppCrash_magpdf-engine.e_…`、`BEX64_magpdf-engine.e_…`，
/// 程序名会被截断）。目录不存在、读不了当作没有。
fn wer_reports() -> BTreeSet<PathBuf> {
    ["ProgramData", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .flat_map(|root| {
            let wer = Path::new(&root).join(r"Microsoft\Windows\WER");
            [wer.join("ReportArchive"), wer.join("ReportQueue")]
        })
        .filter_map(|dir| std::fs::read_dir(dir).ok())
        .flat_map(|entries| entries.filter_map(Result::ok))
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .contains("_magpdf-engine")
        })
        .map(|entry| entry.path())
        .collect()
}

/// 等报告落盘，返回比 `before` 多出来的报告。
fn new_wer_reports(before: &BTreeSet<PathBuf>) -> Vec<PathBuf> {
    std::thread::sleep(WER_SETTLE);
    wer_reports().difference(before).cloned().collect()
}

/// 每个测试一个自己的临时目录。
fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("magpdf-crash-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn dumps_in(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "dmp"))
        .collect()
}

/// `needle` 在 `haystack` 里出现吗（按字节，不分大小写，同时找 UTF-8 和 UTF-16LE 两种写法）。
fn contains_text(haystack: &[u8], needle: &str) -> bool {
    let lower = needle.to_lowercase();
    let utf8 = lower.as_bytes().to_vec();
    let utf16: Vec<u8> = lower.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let fold = |bytes: &[u8]| -> Vec<u8> { bytes.iter().map(u8::to_ascii_lowercase).collect() };
    let hay = fold(haystack);
    [utf8, utf16]
        .iter()
        .any(|pattern| !pattern.is_empty() && hay.windows(pattern.len()).any(|w| w == pattern))
}

fn u32_at(data: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(data[at..at + 4].try_into().unwrap())
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(data[at..at + 8].try_into().unwrap())
}

/// 转储里核对用得上的几样：异常、模块、线程栈。自己按文件格式读，不借被测的代码。
struct Inspected {
    exception_thread: u32,
    exception_code: u32,
    /// 访问冲突的第二个参数：出事的地址。
    exception_address: u64,
    /// （名字，起点，终点）
    modules: Vec<(String, u64, u64)>,
    /// （线程号，栈的起点，栈在文件里的位置，大小）
    stacks: Vec<(u32, u64, usize, usize)>,
}

fn inspect(dump: &[u8]) -> Inspected {
    let streams = u32_at(dump, 8) as usize;
    let directory = u32_at(dump, 12) as usize;
    let mut found = Inspected {
        exception_thread: 0,
        exception_code: 0,
        exception_address: 0,
        modules: Vec::new(),
        stacks: Vec::new(),
    };
    for index in 0..streams {
        let at = directory + index * 12;
        let (kind, rva) = (u32_at(dump, at), u32_at(dump, at + 8) as usize);
        match kind {
            // 异常：线程号、对齐、异常记录（代码 @8，参数个数 @32，参数 @40）
            6 => {
                found.exception_thread = u32_at(dump, rva);
                found.exception_code = u32_at(dump, rva + 8);
                found.exception_address = u64_at(dump, rva + 48);
            }
            // 模块：每个 108 字节，基址 @0、大小 @8、名字的位置 @20（长度（字节）+ UTF-16）
            4 => {
                for module in 0..u32_at(dump, rva) as usize {
                    let at = rva + 4 + module * 108;
                    let (base, size) = (u64_at(dump, at), u64::from(u32_at(dump, at + 8)));
                    let name_at = u32_at(dump, at + 20) as usize;
                    let name_len = u32_at(dump, name_at) as usize;
                    let units: Vec<u16> = dump[name_at + 4..name_at + 4 + name_len]
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|pair| u16::from_le_bytes(*pair))
                        .collect();
                    found
                        .modules
                        .push((String::from_utf16_lossy(&units), base, base + size));
                }
            }
            // 线程：每个 48 字节，线程号 @0，栈：起点 @24、大小 @32、位置 @36
            3 => {
                for thread in 0..u32_at(dump, rva) as usize {
                    let at = rva + 4 + thread * 48;
                    found.stacks.push((
                        u32_at(dump, at),
                        u64_at(dump, at + 24),
                        u32_at(dump, at + 36) as usize,
                        u32_at(dump, at + 32) as usize,
                    ));
                }
            }
            _ => {}
        }
    }
    found
}

#[cfg(debug_assertions)]
#[test]
fn a_crashing_engine_leaves_a_minidump_and_exits_with_the_access_violation_code() {
    // 崩溃前引擎把这段文字放在栈上和堆里；环境变量里也放一份。转储里一个字都不能有（UTF-8、UTF-16 都查）
    let secret = "机密货主张三-合同ABC-998877-SECRET";
    let dir = temp_dir("dump");
    let reports_before = wer_reports();
    let started = std::time::Instant::now();
    let child = engine()
        .arg("--crash-for-test")
        .arg(secret)
        .env("MAGPDF_LOG_DIR", &dir)
        .env("MAGPDF_TEST_SECRET", secret)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let output = child.wait_with_output().unwrap();
    let took = started.elapsed();
    // 退出码和没装崩溃处理时一样：过滤器用异常代码结束进程
    assert_eq!(output.status.code(), Some(ACCESS_VIOLATION), "{output:?}");
    // 没有交给 Windows 错误报告
    let reports = new_wer_reports(&reports_before);
    assert!(
        reports.is_empty(),
        "崩溃交给了 Windows 错误报告：{reports:?}"
    );

    let dumps = dumps_in(&dir);
    // 没有 `.dmp`、留着 `.part`，是没等到写完就结束了
    let files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
    assert_eq!(dumps.len(), 1, "进程 {took:?} 后退出，留下 {files:?}");
    let name = dumps[0].file_name().unwrap().to_string_lossy().into_owned();
    assert!(
        name.starts_with("magpdf-engine-") && name.ends_with(&format!("-{pid}.dmp")),
        "文件名带进程名、时间、进程号：{name}"
    );
    // 写的时候用的 .part 都改完名了，不留半截的
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "part"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
    let bytes = std::fs::read(&dumps[0]).unwrap();
    assert_eq!(&bytes[..4], b"MDMP", "转储文件的开头");
    assert!(bytes.len() > 1024, "转储太小：{} 字节", bytes.len());

    // 清过之后转储还能用：异常、模块、崩溃线程栈上的返回地址都在
    let info = inspect(&bytes);
    assert_eq!(info.exception_code, 0xC000_0005, "异常代码");
    assert_eq!(info.exception_address, 0x10, "出事的地址");
    let (_, engine_start, engine_end) = info
        .modules
        .iter()
        .find(|(name, _, _)| name.eq_ignore_ascii_case("magpdf-engine.exe"))
        .unwrap_or_else(|| panic!("模块列表里没有引擎自己：{:?}", info.modules));
    // 模块路径只剩文件名，没有目录
    assert!(
        info.modules
            .iter()
            .all(|(name, _, _)| !name.contains('\\') && !name.contains('/')),
        "{:?}",
        info.modules
    );
    let (_, stack_start, stack_rva, stack_size) = *info
        .stacks
        .iter()
        .find(|(thread, _, _, _)| *thread == info.exception_thread)
        .expect("崩溃的线程有栈");
    let slots: Vec<u64> = (0..stack_size / 8)
        .map(|index| u64_at(&bytes, stack_rva + index * 8))
        .collect();
    let in_modules = slots
        .iter()
        .filter(|&&value| {
            info.modules
                .iter()
                .any(|(_, start, end)| (*start..*end).contains(&value))
        })
        .count();
    let in_engine = slots
        .iter()
        .filter(|&&value| (*engine_start..*engine_end).contains(&value))
        .count();
    let in_stack = slots
        .iter()
        .filter(|&&value| (stack_start..stack_start + stack_size as u64).contains(&value))
        .count();
    assert!(in_engine >= 1, "栈上没有指向引擎的返回地址：{in_engine}");
    assert!(in_modules >= 3, "栈上指向模块的指针太少：{in_modules}");
    assert!(in_stack >= 1, "栈上没有帧指针：{in_stack}");
    // 其余的 8 字节都被清零，不是指针的值一个也不剩（0 以外的，要么在模块里，要么在栈里）
    let stray = slots
        .iter()
        .filter(|&&value| {
            value != 0
                && !info
                    .modules
                    .iter()
                    .any(|(_, start, end)| (*start..*end).contains(&value))
                && !(stack_start..stack_start + stack_size as u64).contains(&value)
        })
        .count();
    assert_eq!(stray, 0, "栈上还有不是指针的值");
    // 栈上、堆里、环境变量里的文字，转储里都不能有
    for needle in [secret, "机密货主张三", "998877", "SECRET"] {
        assert!(
            !contains_text(&bytes, needle),
            "转储里有测试放进去的文字：{needle}"
        );
    }
    // 转储里不能有用户名、电脑名
    for variable in ["USERNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(variable)
            && value.chars().count() >= 4
        {
            assert!(
                !contains_text(&bytes, &value),
                "转储里有 {variable} 的值：{value}"
            );
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// `abort`（fastfail）不经过异常过滤器，没有我们的转储；靠安装时设的错误模式挡住 Windows 错误报告。
#[cfg(debug_assertions)]
#[test]
fn an_aborting_engine_is_not_handed_to_windows_error_reporting() {
    let dir = temp_dir("abort");
    let reports_before = wer_reports();
    let output = engine()
        .arg("--abort-for-test")
        .env("MAGPDF_LOG_DIR", &dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(FAIL_FAST), "{output:?}");
    let reports = new_wer_reports(&reports_before);
    assert!(
        reports.is_empty(),
        "abort 交给了 Windows 错误报告：{reports:?}"
    );
    let dumps: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|ext| ext == "dmp" || ext == "part")
        })
        .collect();
    assert!(dumps.is_empty(), "{dumps:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 没有日志目录（直接从命令行启动引擎）时不装崩溃转储，崩溃照常，不留文件。
#[cfg(debug_assertions)]
#[test]
fn without_a_log_dir_the_engine_still_crashes_the_normal_way() {
    let dir = temp_dir("nodir");
    let output = engine()
        .arg("--crash-for-test")
        .env_remove("MAGPDF_LOG_DIR")
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(output.code(), Some(ACCESS_VIOLATION));
    assert!(dumps_in(&dir).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// panic 之后标准错误上只有位置和调用栈，没有 panic 的消息。
#[cfg(debug_assertions)]
#[test]
fn a_panic_is_logged_without_its_message() {
    let secret = "机密-货主张三-合同ABC-998877";
    let output = engine()
        .arg("--panic-for-test")
        .arg(secret)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(101), "Rust 的 panic 退出码");
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(!stderr.contains(secret), "消息漏进了标准错误：\n{stderr}");
    assert!(!stderr.contains("机密"), "{stderr}");
    assert!(!stderr.contains("998877"), "{stderr}");
    assert!(stderr.contains("panic：线程"), "没有位置那一行：\n{stderr}");
    assert!(
        stderr.contains("main.rs:"),
        "位置里要有文件名和行号：\n{stderr}"
    );
    assert!(stderr.contains("消息不记"), "{stderr}");
    // 每一行都是 tracing 的格式，主进程能认出来
    for line in stderr.lines().filter(|line| line.contains("panic：")) {
        assert!(line.contains(" ERROR "), "{line}");
    }
}

/// 发布版里没有这三个隐藏参数：当成不认识的参数，不崩溃、不留转储。
#[cfg(not(debug_assertions))]
#[test]
fn release_builds_have_no_crash_switches() {
    let dir = temp_dir("release");
    for flag in ["--crash-for-test", "--abort-for-test", "--panic-for-test"] {
        let output = engine()
            .arg(flag)
            .env("MAGPDF_LOG_DIR", &dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1), "{flag}：{output:?}");
        assert!(String::from_utf8_lossy(&output.stderr).contains("未知参数"));
    }
    assert!(dumps_in(&dir).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}
