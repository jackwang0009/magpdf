//! 打印机的 Windows 接口（`windows` crate，MIT OR Apache-2.0）。本 crate 里调 Win32 的 `unsafe` 都在这个目录下。
//!
//! 每个 `unsafe` 的前提写在各自的 `// SAFETY:` 注释里。对外都是安全的接口，约定：
//! - 界面交回来的驱动设置（Base64）不可信：[`DevMode::from_untrusted`] 先查格式，再让驱动校验一遍，
//!   之后用的都是驱动自己写出来的那份，界面的字节不会直接交给 `CreateDC`；
//! - 打印机句柄、设备上下文都在析构时关闭，打印到一半丢弃会 `AbortDoc`，不会留下半截任务。

mod caps;
mod dc;
mod devmode;
mod dialog;
mod os;
mod prepare;
mod printers;
mod wide;

pub use caps::{Capabilities, capabilities, device_geometry};
pub use dc::PrintDc;
pub use devmode::{DevMode, DevModeEdit};
pub use dialog::show_properties;
pub use prepare::{Prepared, devmode_for_settings, prepare};
pub use printers::{default_printer_name, list_printers, printer_info};
