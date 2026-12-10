//! 各个 libFuzzer 目标共用的部分。

/// 换掉 libfuzzer-sys 在 panic 时用的钩子，在每个目标的 `init:` 里调。
///
/// libfuzzer-sys 的钩子打印完就调 `std::process::abort()`，这在 Windows 上是 `__fastfail`：
/// 进程直接结束，libFuzzer 来不及把出问题的输入写进 `artifacts/`。这里改调 C 运行库的
/// `abort()`，它先发 SIGABRT，libFuzzer 接到后照常写出输入（`-handle_abrt=1` 是默认值）。
/// 其他平台上两种 `abort` 都会发 SIGABRT，换了也一样。
pub fn abort_catchably_on_panic() {
    unsafe extern "C" {
        fn abort() -> !;
    }
    // libfuzzer-sys 的钩子里包着默认钩子，没法取出来单独用，所以自己打印。
    drop(std::panic::take_hook());
    std::panic::set_hook(Box::new(|info| {
        let thread = std::thread::current();
        eprintln!("\nthread '{}' {info}", thread.name().unwrap_or("<unnamed>"));
        let backtrace = std::backtrace::Backtrace::capture();
        if backtrace.status() == std::backtrace::BacktraceStatus::Captured {
            eprintln!("{backtrace}");
        }
        // SAFETY: C 运行库的 `abort()` 没有参数，也不会返回；Windows 和 Unix 的运行库里都有。
        unsafe { abort() }
    }));
}
