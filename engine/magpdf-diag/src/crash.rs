//! 崩溃转储（方案 13.4，Windows）：主进程、引擎、任务进程都装。未处理的异常（访问冲突、栈溢出尽力而为）
//! 写一份 `.dmp` 到日志目录，文件名带进程名、时间、进程号，然后用 `TerminateProcess` 结束自己：退出码还是异常
//! 代码，主进程重启引擎的逻辑不变。
//!
//! 结束自己是为了不交给 Windows 错误报告（WER）：它会把报告发给微软，里面可能有内存内容。两道都要：
//! - 过滤器里直接结束进程，不返回给系统（返回了，系统默认会启动 WER）。这一道不靠下面的错误模式：错误模式
//!   进程里哪段代码都能改掉；
//! - 安装时把 `SEM_NOGPFAULTERRORBOX` 加进进程的错误模式（子进程会继承），挡住不经过过滤器的崩溃。`abort`
//!   这类 fastfail 由系统直接结束进程，没有我们的转储，只看得到退出码 0xC0000409。
//!
//! 代价：系统的 LocalDumps 和事后调试器也收不到这几个进程的崩溃。连着调试器运行时不受影响（那时系统不调
//! 过滤器，异常交给调试器）。
//!
//! 转储用 `MiniDumpWriteDump`，类型是 `MiniDumpNormal | MiniDumpFilterMemory | MiniDumpFilterModulePaths`，
//! 再加 `MiniDumpWithoutOptionalData | MiniDumpWithoutAuxiliaryState` 两个只会让内容更少的开关：
//! 模块路径去掉用户名，不带堆内存，也不带进程的环境变量和命令行（那是 `MiniDumpWithProcessThreadData`
//! 才有的）。但实测系统的 `MiniDumpFilterMemory` 没有清掉崩溃线程的栈（栈上的局部缓冲、文字原样留着），
//! 所以转储写完后还要再过一遍 [`crate::dumpscrub`]：栈只留指向模块或栈的指针，其余内存块清零，函数表
//! 一段去掉，这台电脑的用户名、电脑名不管在哪儿都抹掉。过不了这一遍（结构对不上）的转储直接删掉。
//! 转储先写成 `.dmp.part`，过完这一遍才改名成 `.dmp`：进程中途被杀，也不会留下一份没清理的 `.dmp`。
//!
//! 异常过滤器里能做的事很有限（堆可能已经坏了、栈溢出时只剩一点点栈），所以：
//! - 安装时就起好一个专门写转储的线程、建好两个事件、把文件路径的缓冲和前半截准备好（放在堆里，不放在栈上：
//!   写转储的线程自己的栈也会进转储）；
//! - 过滤器里不分配内存：把异常代码和指针记下来、通知写转储的线程、等它写完（最多 [`DUMP_WAIT_MS`] 毫秒），
//!   然后结束进程；
//! - 写转储的线程也不分配内存：文件名在准备好的缓冲里拼，`CreateFileW`、`MiniDumpWriteDump` 直接调，
//!   清理用文件映射就地改。`MiniDumpWriteDump` 自己要用堆，堆被崩溃的线程占着的时候会卡住，这时候等满
//!   时间就放弃，进程照常结束。

use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError};

use windows::Win32::Foundation::{
    CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CREATE_NEW, CreateFileW, DeleteFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, GetFileSizeEx,
    MOVEFILE_REPLACE_EXISTING, MoveFileExW,
};
use windows::Win32::System::Diagnostics::Debug::{
    EXCEPTION_CONTINUE_SEARCH, EXCEPTION_EXECUTE_HANDLER, EXCEPTION_POINTERS, GetErrorMode,
    MINIDUMP_EXCEPTION_INFORMATION, MiniDumpFilterMemory, MiniDumpFilterModulePaths,
    MiniDumpNormal, MiniDumpWithoutAuxiliaryState, MiniDumpWithoutOptionalData, MiniDumpWriteDump,
    SEM_NOGPFAULTERRORBOX, SetErrorMode, SetUnhandledExceptionFilter, THREAD_ERROR_MODE,
};
use windows::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_WRITE, FlushViewOfFile, MapViewOfFile, PAGE_READWRITE,
    UnmapViewOfFile,
};
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThreadId, INFINITE, SetEvent,
    TerminateProcess, WaitForSingleObject,
};
use windows::core::{BOOL, PCWSTR};

use crate::{dumpscrub, logfile, scrub};

/// 最多留几份转储。
pub const KEEP_DUMPS: usize = 5;
/// 异常过滤器最多等多久写转储（毫秒）。写不出来也照样结束进程。
///
/// 平时不到 0.1 秒就写完，这只是上限。原来是 2 秒，刚开机、正忙的机器上不够（2026-12-25 GitHub 的机器上有一次没等到），
/// 转储就丢了。引擎卡在这里时用户不用干等 10 秒：写转储时别的线程都停着，心跳 5 秒没有应答，主进程就把它换掉。
pub const DUMP_WAIT_MS: u32 = 10_000;
/// 转储文件的路径最多多少个 UTF-16 字符（含结尾的 0）。
const PATH_CAP: usize = 1024;
/// 拿不到异常记录时进程的退出码（`STATUS_UNSUCCESSFUL`）。
const UNKNOWN_EXCEPTION_EXIT_CODE: u32 = 0xC000_0001;
/// 写到一半的转储的后缀；清理完才改成 `.dmp`。
const PART_SUFFIX: &str = ".part";
/// 转储再大也不会超过这么多字节；超过的不是正常的转储，不去清理（直接删）。
const MAX_DUMP_BYTES: usize = 256 * 1024 * 1024;

/// 过滤器要用的一切，安装时准备好。
struct State {
    /// 通知写转储的线程“来活了”（自动复位）。句柄值，用的时候转回 `HANDLE`。
    request: usize,
    /// 写转储的线程通知“写完了”（手动复位，崩溃的线程不止一个时都能等到）。
    done: usize,
    /// 转储文件的路径缓冲：开头是前半截 `<目录>\<进程名>-`，后面由写转储的线程补上时间和进程号。
    /// 放在堆里，只有写转储的线程碰它。
    paths: Mutex<Paths>,
    /// 路径前半截的长度。
    prefix_len: usize,
    process_id: u32,
    /// 要从转储里抹掉的名字（用户名、电脑名等，UTF-8 和 UTF-16 各一份），安装时就算好。
    names: Vec<Vec<u8>>,
    /// 崩溃的线程记下来的异常指针、线程号。
    exception: AtomicPtr<EXCEPTION_POINTERS>,
    thread_id: AtomicU32,
    /// 第一个崩溃的线程的异常代码，进程拿它当退出码：几个线程同时崩、都在等转储时，不能变成后来那个的代码。
    exit_code: AtomicU32,
    /// 已经有线程在处理崩溃了。
    crashing: AtomicBool,
}

/// 写转储用的两个路径缓冲，各 `PATH_CAP` 个 UTF-16 字符，以 0 结尾。
struct Paths {
    /// 转储的正式路径 `….dmp`。
    dump: Vec<u16>,
    /// 写的时候用的临时路径 `….dmp.part`。
    part: Vec<u16>,
}

static STATE: OnceLock<State> = OnceLock::new();

/// 装上崩溃处理。`dir` 是放转储的目录（日志目录），`process_name` 写在转储的文件名里（`magpdf-engine`）。
/// 整个进程装一次；再调用什么也不做。建不出事件、起不了线程时返回错误（程序照常运行，只是没有转储；错误报告
/// 照样挡住）。
pub fn install(dir: &Path, process_name: &str) -> io::Result<()> {
    if STATE.get().is_some() {
        return Ok(());
    }
    // 放在所有可能失败的步骤前面：后面哪一步不成，崩溃都照样不交给错误报告
    suppress_error_reports();
    std::fs::create_dir_all(dir)?;
    let path = path_buffer(dir, process_name)?;
    // SAFETY: 不命名、不传安全属性的事件，句柄由本模块一直持有到进程结束。
    let request =
        unsafe { CreateEventW(None, false, false, PCWSTR::null()) }.map_err(io::Error::other)?;
    // SAFETY: 同上。
    let done =
        unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.map_err(io::Error::other)?;
    // SAFETY: 没有参数的查询。
    let process_id = unsafe { GetCurrentProcessId() };
    let state = State {
        request: request.0 as usize,
        done: done.0 as usize,
        prefix_len: path.1,
        paths: Mutex::new(Paths {
            dump: path.0,
            part: vec![0u16; PATH_CAP],
        }),
        process_id,
        names: dumpscrub::name_patterns(scrub::Scrubber::for_this_machine().identity_names()),
        exception: AtomicPtr::new(std::ptr::null_mut()),
        thread_id: AtomicU32::new(0),
        exit_code: AtomicU32::new(UNKNOWN_EXCEPTION_EXIT_CODE),
        crashing: AtomicBool::new(false),
    };
    if STATE.set(state).is_err() {
        return Ok(());
    }
    std::thread::Builder::new()
        .name("magpdf-crash-dump".to_owned())
        .spawn(|| {
            if let Some(state) = STATE.get() {
                dump_writer(state);
            }
        })?;
    // 换下来的过滤器（C 运行库的）不留：我们的过滤器自己结束进程，异常不再往下交。
    // SAFETY: `exception_filter` 的签名和系统要求的一样；它只碰 `STATE` 里已经准备好的东西。
    unsafe { SetUnhandledExceptionFilter(Some(exception_filter)) };
    Ok(())
}

/// 把 `SEM_NOGPFAULTERRORBOX` 加进本进程的错误模式，原有的位不动。系统看到它就不启动错误报告，直接结束进程；
/// fastfail 不经过异常过滤器，只靠这一项挡。
fn suppress_error_reports() {
    // SAFETY: 只读写本进程的错误模式。
    unsafe {
        SetErrorMode(THREAD_ERROR_MODE(GetErrorMode()) | SEM_NOGPFAULTERRORBOX);
    }
}

/// 一次分配够：缓冲的容量一开始就是 `PATH_CAP`，不会在拼路径时重新分配（重新分配会在堆里留下半截路径的残片）。
/// 返回（缓冲，前半截的长度）。
fn path_buffer(dir: &Path, process_name: &str) -> io::Result<(Vec<u16>, usize)> {
    let mut buffer: Vec<u16> = Vec::with_capacity(PATH_CAP);
    buffer.extend(dir.as_os_str().encode_wide());
    if buffer.last() != Some(&u16::from(b'\\')) {
        buffer.push(u16::from(b'\\'));
    }
    buffer.extend(process_name.encode_utf16());
    buffer.push(u16::from(b'-'));
    // 后面还要放 年月日-时分秒-进程号.dmp 和结尾的 0
    if buffer.len() + 40 > PATH_CAP {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "日志目录的路径太长，没法写转储",
        ));
    }
    let prefix_len = buffer.len();
    buffer.resize(PATH_CAP, 0);
    Ok((buffer, prefix_len))
}

/// 只留最近的 [`KEEP_DUMPS`] 份转储，删掉更早的；上次写到一半就被杀掉、留下的 `.dmp.part`（没清理过，不能留）
/// 也一并删掉（别的进程正在写的那份删不掉，跳过）。
pub fn prune_dumps(dir: &Path) -> usize {
    let _ = logfile::prune(dir, "magpdf-", &format!(".dmp{PART_SUFFIX}"), 0);
    logfile::prune(dir, "magpdf-", ".dmp", KEEP_DUMPS)
}

/// 系统的未处理异常过滤器。崩溃的线程在这里等转储写完，然后结束进程，不返回给系统（见模块说明）。
unsafe extern "system" fn exception_filter(info: *const EXCEPTION_POINTERS) -> i32 {
    let Some(state) = STATE.get() else {
        return EXCEPTION_CONTINUE_SEARCH;
    };
    if !state.crashing.swap(true, Ordering::SeqCst) {
        // SAFETY: `info` 是系统给过滤器的异常信息（或空指针），过滤器返回之前一直有效。
        let code = unsafe { exception_code(info) };
        // 要在通知写转储之前记下：转储一写完，同时崩的别的线程就会拿它结束进程
        state.exit_code.store(code, Ordering::SeqCst);
        state.exception.store(info.cast_mut(), Ordering::SeqCst);
        // SAFETY: 没有参数的查询。
        let thread_id = unsafe { GetCurrentThreadId() };
        state.thread_id.store(thread_id, Ordering::SeqCst);
        // SAFETY: `request` 是安装时建的事件，进程结束前一直有效。
        if unsafe { SetEvent(HANDLE(state.request as *mut c_void)) }.is_err() {
            // 通知不到就没有人写，不用等
            return end_process(code);
        }
    }
    // 第一个崩溃的线程在等，同时崩的别的线程也等（转储没写完就退出会留下半截文件）；
    // 写转储的线程自己崩了的话没有人通知，等满时间就放弃
    // SAFETY: `done` 是安装时建的事件，进程结束前一直有效。
    let _ = unsafe { WaitForSingleObject(HANDLE(state.done as *mut c_void), DUMP_WAIT_MS) };
    end_process(state.exit_code.load(Ordering::SeqCst))
}

/// 异常记录里的代码；指针是空的时候给 [`UNKNOWN_EXCEPTION_EXIT_CODE`]。
///
/// # Safety
/// `info` 是空指针，或者指向有效的异常信息（里面的记录指针同样是空的或有效的）。
unsafe fn exception_code(info: *const EXCEPTION_POINTERS) -> u32 {
    // SAFETY: 调用方保证非空的指针都有效。
    let record = unsafe { info.as_ref().and_then(|info| info.ExceptionRecord.as_ref()) };
    record.map_or(UNKNOWN_EXCEPTION_EXIT_CODE, |record| {
        record.ExceptionCode.0.cast_unsigned()
    })
}

/// 用 `code` 结束本进程。返回值给过滤器用，只有结束不成时才走得到：让系统直接结束进程，这样也不启动错误报告。
fn end_process(code: u32) -> i32 {
    // SAFETY: 伪句柄指本进程。
    let _ = unsafe { TerminateProcess(GetCurrentProcess(), code) };
    EXCEPTION_EXECUTE_HANDLER
}

/// 写转储的线程：等着，来活了就写一份，写完通知崩溃的线程。
fn dump_writer(state: &'static State) {
    loop {
        // SAFETY: `request` 是安装时建的事件，进程结束前一直有效。
        let waited = unsafe { WaitForSingleObject(HANDLE(state.request as *mut c_void), INFINITE) };
        if waited != WAIT_OBJECT_0 {
            return;
        }
        write_dump(state);
        // SAFETY: `done` 是安装时建的事件，进程结束前一直有效。
        let _ = unsafe { SetEvent(HANDLE(state.done as *mut c_void)) };
    }
}

/// 写一份转储：先写成 `.part`，清理一遍，没问题再改名成 `.dmp`。不分配内存。任何一步不成就把 `.part` 删掉。
fn write_dump(state: &State) {
    // 只有这个线程碰缓冲；崩溃的线程不碰它，所以不会被它的锁卡住
    let mut paths = state.paths.lock().unwrap_or_else(PoisonError::into_inner);
    let Paths { dump, part } = &mut *paths;
    if !dump_path(state, dump) || !part_path(dump, part) {
        return;
    }
    // SAFETY: `part` 以 0 结尾；文件可读可写（清理时要映射），只让别人读。
    let file = unsafe {
        CreateFileW(
            PCWSTR(part.as_ptr()),
            GENERIC_READ.0 | GENERIC_WRITE.0,
            FILE_SHARE_READ,
            None,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    };
    let Ok(file) = file else {
        return;
    };
    if file == INVALID_HANDLE_VALUE {
        return;
    }
    let exception = state.exception.load(Ordering::SeqCst);
    let information = MINIDUMP_EXCEPTION_INFORMATION {
        ThreadId: state.thread_id.load(Ordering::SeqCst),
        ExceptionPointers: exception,
        ClientPointers: BOOL(0),
    };
    let with_exception = if exception.is_null() {
        None
    } else {
        Some(&raw const information)
    };
    // SAFETY: 当前进程的伪句柄和进程号都是自己的；`file` 是刚打开的可写文件；`information` 指向崩溃的线程栈上
    // 还有效的异常记录（崩溃的线程正在等我们）；ClientPointers 为假，说明指针在本进程里。
    let written = unsafe {
        MiniDumpWriteDump(
            GetCurrentProcess(),
            state.process_id,
            file,
            MiniDumpNormal
                | MiniDumpFilterMemory
                | MiniDumpFilterModulePaths
                | MiniDumpWithoutOptionalData
                | MiniDumpWithoutAuxiliaryState,
            with_exception,
            None,
            None,
        )
    };
    let clean = written.is_ok() && scrub_file(file, &state.names);
    // SAFETY: `file` 是上面打开的句柄，只在这里关一次。
    let _ = unsafe { CloseHandle(file) };
    // SAFETY: `part`、`dump` 都以 0 结尾；改名只在清理成功之后。
    let published = clean
        && unsafe {
            MoveFileExW(
                PCWSTR(part.as_ptr()),
                PCWSTR(dump.as_ptr()),
                MOVEFILE_REPLACE_EXISTING,
            )
        }
        .is_ok();
    if !published {
        // SAFETY: `part` 以 0 结尾，仍然有效。
        let _ = unsafe { DeleteFileW(PCWSTR(part.as_ptr())) };
    }
}

/// 把刚写完的转储文件映射进内存，就地清理（[`dumpscrub::scrub`]）。成功返回 `true`。
fn scrub_file(file: HANDLE, names: &[Vec<u8>]) -> bool {
    let mut size = 0i64;
    // SAFETY: `file` 是刚写完、还开着的转储文件；`size` 是本地变量。
    if unsafe { GetFileSizeEx(file, &raw mut size) }.is_err() {
        return false;
    }
    let len = match usize::try_from(size) {
        Ok(len) if len > 0 && len <= MAX_DUMP_BYTES => len,
        _ => return false,
    };
    // SAFETY: 不命名、不传安全属性的文件映射，映射整个文件；`file` 是可读可写打开的。
    let Ok(mapping) =
        (unsafe { CreateFileMappingW(file, None, PAGE_READWRITE, 0, 0, PCWSTR::null()) })
    else {
        return false;
    };
    // SAFETY: `mapping` 是上面建的映射对象；从头映射整个文件。
    let view = unsafe { MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, 0) };
    let mut clean = false;
    if !view.Value.is_null() {
        // SAFETY: `view` 指向刚映射的、`len` 字节的文件内容；映射在下面解除之前一直有效，这期间别处不碰它。
        let dump = unsafe { std::slice::from_raw_parts_mut(view.Value.cast::<u8>(), len) };
        let cleaned = dumpscrub::scrub(dump, names).is_ok();
        // SAFETY: 同一个视图，`dump` 之后不再用。
        let flushed = unsafe { FlushViewOfFile(view.Value, 0) }.is_ok();
        clean = cleaned && flushed;
        // SAFETY: 同一个视图，只在这里解除一次。
        let _ = unsafe { UnmapViewOfFile(view) };
    }
    // SAFETY: `mapping` 只在这里关一次。
    let _ = unsafe { CloseHandle(mapping) };
    clean
}

/// 在 `dump`（以 0 结尾的路径）后面加上 `.part`，放进 `part`。不分配内存。放不下返回 `false`。
fn part_path(dump: &[u16], part: &mut [u16]) -> bool {
    let len = dump
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(dump.len());
    let mut writer = PathWriter { out: part, len: 0 };
    let fits = dump.iter().take(len).all(|&unit| writer.push(unit))
        && PART_SUFFIX.encode_utf16().all(|unit| writer.push(unit));
    if fits {
        writer.finish();
    }
    fits
}

/// 往定长缓冲里一个字符一个字符地拼路径，满了就报告放不下。
struct PathWriter<'a> {
    out: &'a mut [u16],
    len: usize,
}

impl PathWriter<'_> {
    fn push(&mut self, unit: u16) -> bool {
        // 留一个位置放结尾的 0
        if self.len + 1 >= self.out.len() {
            return false;
        }
        self.out[self.len] = unit;
        self.len += 1;
        true
    }

    /// 写一个十进制数，至少 `width` 位。
    fn number(&mut self, value: u32, width: usize) -> bool {
        decimal(value, width)
            .into_iter()
            .flatten()
            .all(|digit| self.push(u16::from(digit)))
    }

    /// 补上结尾的 0。
    fn finish(self) {
        self.out[self.len] = 0;
    }
}

/// 在路径缓冲里（开头已经是前半截）补上 年月日-时分秒 + `-` + 进程号 + `.dmp` + 结尾的 0。不分配内存。
/// 放不下返回 `false`。
fn dump_path(state: &State, out: &mut [u16]) -> bool {
    // SAFETY: 没有参数的查询。
    let now = unsafe { GetLocalTime() };
    let mut writer = PathWriter {
        out,
        len: state.prefix_len,
    };
    let fits = writer.number(u32::from(now.wYear), 4)
        && writer.number(u32::from(now.wMonth), 2)
        && writer.number(u32::from(now.wDay), 2)
        && writer.push(u16::from(b'-'))
        && writer.number(u32::from(now.wHour), 2)
        && writer.number(u32::from(now.wMinute), 2)
        && writer.number(u32::from(now.wSecond), 2)
        && writer.push(u16::from(b'-'))
        && writer.number(state.process_id, 1)
        && b".dmp".iter().all(|&unit| writer.push(u16::from(unit)));
    if fits {
        writer.finish();
    }
    fits
}

/// 十进制数字，至少 `width` 位（不够补 0），最多 10 位。放在定长数组里，没有用到的位是 `None`。
fn decimal(value: u32, width: usize) -> [Option<u8>; 10] {
    let mut digits = [0u8; 10];
    let mut count = 0;
    let mut rest = value;
    loop {
        digits[count] = b'0' + u8::try_from(rest % 10).unwrap_or(0);
        count += 1;
        rest /= 10;
        if rest == 0 {
            break;
        }
    }
    let total = count.max(width.min(10));
    let mut out = [None; 10];
    for (position, slot) in out.iter_mut().enumerate().take(total) {
        let from_right = total - 1 - position;
        *slot = Some(if from_right < count {
            digits[from_right]
        } else {
            b'0'
        });
    }
    out
}

/// 故意访问一个无效地址，让进程以访问冲突（0xC0000005）崩溃。只有调试版有，测试用：集成测试靠它核对转储。
///
/// `marker` 是测试给的一段文字，崩溃前把它放在三个地方：栈上的局部数组（UTF-16 和 UTF-8 各一份，模拟栈上的
/// 文字缓冲）、堆里的 `String`，集成测试再核对转储里一个字也没有。
#[cfg(debug_assertions)]
pub fn crash_for_test(marker: &str) -> ! {
    let mut on_stack_utf16 = [0u16; 128];
    for (slot, unit) in on_stack_utf16.iter_mut().zip(marker.encode_utf16()) {
        *slot = unit;
    }
    let mut on_stack_utf8 = [0u8; 256];
    for (slot, byte) in on_stack_utf8.iter_mut().zip(marker.bytes()) {
        *slot = byte;
    }
    let on_heap = marker.to_owned();
    std::hint::black_box((&on_stack_utf16, &on_stack_utf8, &on_heap));
    // 装了崩溃处理时不在这里设错误模式，会盖住被测的行为；没装（没有日志目录）时才设：测试里崩溃不弹
    // Windows 的“程序已停止工作”对话框，也不发错误报告
    if STATE.get().is_none() {
        suppress_error_reports();
    }
    // SAFETY: 故意的。0x10 在系统保留的低地址里，写它一定触发访问冲突；非空、对齐，所以调试版的
    // `write_volatile` 前置检查不会先拦下来。
    unsafe {
        std::ptr::write_volatile(0x10 as *mut u8, 1);
    }
    // 到不了这里；编译器不知道上面那一步会崩，所以前面三份文字一直活到崩溃的那一刻
    std::hint::black_box((&on_stack_utf16, &on_stack_utf8, &on_heap));
    std::process::abort()
}

/// 用 `abort` 结束进程（fastfail，不经过异常过滤器）。只有调试版有，测试用：集成测试靠它核对这种崩溃也没有
/// 交给 Windows 错误报告。
#[cfg(debug_assertions)]
pub fn abort_for_test() -> ! {
    // 装了崩溃处理时不设：被测的正是安装时设的错误模式
    if STATE.get().is_none() {
        suppress_error_reports();
    }
    std::process::abort()
}

#[cfg(test)]
mod tests {
    use windows::Win32::Foundation::NTSTATUS;
    use windows::Win32::System::Diagnostics::Debug::EXCEPTION_RECORD;

    use super::*;

    fn state_with(prefix: &str) -> State {
        let mut dump = vec![0u16; PATH_CAP];
        let units: Vec<u16> = prefix.encode_utf16().collect();
        dump[..units.len()].copy_from_slice(&units);
        State {
            request: 0,
            done: 0,
            paths: Mutex::new(Paths {
                dump,
                part: vec![0u16; PATH_CAP],
            }),
            prefix_len: units.len(),
            process_id: 4321,
            names: Vec::new(),
            exception: AtomicPtr::new(std::ptr::null_mut()),
            thread_id: AtomicU32::new(0),
            exit_code: AtomicU32::new(UNKNOWN_EXCEPTION_EXIT_CODE),
            crashing: AtomicBool::new(false),
        }
    }

    fn text(buffer: &[u16]) -> String {
        let end = buffer
            .iter()
            .position(|&unit| unit == 0)
            .unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..end])
    }

    #[test]
    fn the_dump_name_has_process_time_and_pid() {
        let state = state_with(r"C:\logs\magpdf-engine-");
        let mut paths = state.paths.lock().unwrap();
        assert!(dump_path(&state, &mut paths.dump));
        let path = text(&paths.dump);
        // C:\logs\magpdf-engine-20261217-101112-4321.dmp
        assert!(path.starts_with(r"C:\logs\magpdf-engine-"), "{path}");
        let name = path.rsplit('\\').next().unwrap();
        let parts: Vec<&str> = name
            .trim_start_matches("magpdf-engine-")
            .split('-')
            .collect();
        assert_eq!(parts.len(), 3, "{name}");
        assert_eq!(parts[0].len(), 8, "年月日：{name}");
        assert_eq!(parts[1].len(), 6, "时分秒：{name}");
        assert_eq!(parts[2], "4321.dmp");
        assert!(parts[0].bytes().all(|b| b.is_ascii_digit()));
        assert!(parts[1].bytes().all(|b| b.is_ascii_digit()));
    }

    #[test]
    fn the_part_path_is_the_dump_path_plus_a_suffix() {
        let state = state_with(r"C:\日志\magpdf-engine-");
        let mut paths = state.paths.lock().unwrap();
        let Paths { dump, part } = &mut *paths;
        assert!(dump_path(&state, dump));
        assert!(part_path(dump, part));
        let dump_text = text(dump);
        assert!(dump_text.ends_with("-4321.dmp"), "{dump_text}");
        assert_eq!(text(part), format!("{dump_text}.part"));
    }

    #[test]
    fn a_path_that_does_not_fit_is_refused() {
        let state = state_with(&"x".repeat(PATH_CAP - 5));
        let mut paths = state.paths.lock().unwrap();
        assert!(!dump_path(&state, &mut paths.dump));
        // 正式路径刚好放得下、加上后缀就放不下的，也要拒绝
        let mut tight = vec![u16::from(b'x'); PATH_CAP - 3];
        tight.extend([0, 0, 0]);
        let mut part = vec![0u16; PATH_CAP];
        assert!(!part_path(&tight, &mut part));
    }

    #[test]
    fn the_buffer_is_allocated_once_and_keeps_the_prefix() {
        let (buffer, prefix_len) =
            path_buffer(Path::new(r"C:\日志 目录"), "magpdf-engine").unwrap();
        assert_eq!(buffer.len(), PATH_CAP);
        assert_eq!(buffer.capacity(), PATH_CAP);
        assert_eq!(text(&buffer[..prefix_len]), r"C:\日志 目录\magpdf-engine-");
        let long = "x".repeat(PATH_CAP);
        assert!(path_buffer(Path::new(&long), "magpdf-engine").is_err());
    }

    #[test]
    fn pruning_keeps_the_newest_five_dumps_and_removes_unfinished_ones() {
        let dir = std::env::temp_dir().join(format!("magpdf-diag-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let now = std::time::SystemTime::now();
        let make = |name: &str, age_secs: u64| {
            let file = std::fs::File::create(dir.join(name)).unwrap();
            file.set_modified(now - std::time::Duration::from_secs(age_secs))
                .unwrap();
        };
        for index in 0..8u64 {
            make(
                &format!("magpdf-engine-20260101-00000{index}-1.dmp"),
                100 - index * 10,
            );
        }
        make("magpdf-engine-20260101-000009-1.dmp.part", 5);
        make("别的文件.dmp", 500);
        prune_dumps(&dir);
        let mut left: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        // 修改时间最近的五份留下（序号大的更新），半截的 .part 删掉，不是我们的文件不碰
        assert_eq!(
            left,
            [
                "magpdf-engine-20260101-000003-1.dmp",
                "magpdf-engine-20260101-000004-1.dmp",
                "magpdf-engine-20260101-000005-1.dmp",
                "magpdf-engine-20260101-000006-1.dmp",
                "magpdf-engine-20260101-000007-1.dmp",
                "别的文件.dmp",
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_exit_code_is_the_exception_code_or_a_fixed_one() {
        let mut record = EXCEPTION_RECORD {
            ExceptionCode: NTSTATUS(0xC000_0005_u32.cast_signed()),
            ..Default::default()
        };
        let mut info = EXCEPTION_POINTERS {
            ExceptionRecord: &raw mut record,
            ..Default::default()
        };
        // SAFETY: 传进去的是空指针，或者指向上面两个局部变量。
        unsafe {
            assert_eq!(exception_code(&raw const info), 0xC000_0005);
            info.ExceptionRecord = std::ptr::null_mut();
            assert_eq!(exception_code(&raw const info), UNKNOWN_EXCEPTION_EXIT_CODE);
            assert_eq!(
                exception_code(std::ptr::null()),
                UNKNOWN_EXCEPTION_EXIT_CODE
            );
        }
    }

    #[test]
    fn decimal_pads_to_the_width() {
        let digits = |value, width| -> String {
            decimal(value, width)
                .into_iter()
                .flatten()
                .map(char::from)
                .collect()
        };
        assert_eq!(digits(7, 2), "07");
        assert_eq!(digits(2026, 4), "2026");
        assert_eq!(digits(0, 2), "00");
        assert_eq!(digits(12345, 1), "12345");
        assert_eq!(digits(4_294_967_295, 1), "4294967295");
    }
}
