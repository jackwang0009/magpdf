//! 诊断（方案 13.4、《发布手册》第 7 节）：主进程、引擎、任务进程共用，不依赖 PDFium。
//!
//! 软件不联网、不收集数据，出了问题只能靠用户把诊断包发给客服，所以日志、崩溃转储、诊断包里**默认不许有客户的
//! 东西**：文档内容、组件参数、识别出来的字、文件名和路径、Windows 用户名、电脑名、打印机名。这个 crate 的每一块
//! 都为这一条服务：
//!
//! - [`scrub`]：写文件之前的最后一道保险，路径、用户名、电脑名换掉；
//! - [`logfile`]、[`layer`]、[`relay`]：日志文件（固定记 info 以上，5 MB 封顶，留最近 10 个），主进程自己的
//!   `tracing` 事件和收下来的子进程标准错误都写进去；
//! - [`panic`]：panic 钩子，只写位置和调用栈，不写消息；
//! - [`crash`]（Windows）：崩溃转储，不带堆内存；
//! - [`sysinfo`]、[`bundle`]：导出诊断包（《系统信息.txt》的事实、zip 的写法）。

pub mod bundle;
mod clock;
pub mod dumpscrub;
pub mod exit_code;
pub mod layer;
pub mod logfile;
pub mod panic;
pub mod relay;
pub mod scrub;
pub mod sysinfo;

#[cfg(windows)]
pub mod crash;

/// 主进程启动引擎、任务进程时用这个环境变量告诉它们日志和崩溃转储的目录。
pub const LOG_DIR_ENV: &str = "MAGPDF_LOG_DIR";

/// 子进程（引擎、任务进程）启动时调一次，放在 `tracing` 初始化之后：装上 panic 钩子（只写位置和调用栈，
/// 不写消息，写到标准错误上由主进程收进日志），再按 [`LOG_DIR_ENV`] 装崩溃转储。
/// 没有这个环境变量（直接从命令行启动引擎）就不装崩溃转储。`process_name` 写在转储文件名里。
pub fn install_child(process_name: &str) {
    panic::install(panic::PanicOutput::Child);
    #[cfg(windows)]
    if let Some(dir) = std::env::var_os(LOG_DIR_ENV).filter(|dir| !dir.is_empty())
        && let Err(error) = crash::install(std::path::Path::new(&dir), process_name)
    {
        // 装不上程序照常运行，只是崩溃时没有转储
        tracing::warn!("没能装上崩溃转储：{error}");
    }
    #[cfg(not(windows))]
    let _ = process_name;
}
