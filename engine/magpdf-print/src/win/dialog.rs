//! 驱动自己的“属性”对话框（`DocumentPropertiesW` 加 `DM_IN_PROMPT`）：纸张来源、打印质量、各家驱动的
//! 私有选项都在里面，这些没法统一成界面上的选项，只能让驱动自己弹。

use std::ffi::c_void;

use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::DM_IN_PROMPT;

use super::devmode::{DevMode, Outcome, driver_call};
use crate::error::PrintError;

/// 弹出这台打印机的属性对话框，返回用户改过的驱动设置；用户点了“取消”返回 `None`。
///
/// 对话框是模态的，会一直阻塞到用户关掉它，所以不能在异步运行时的线程里直接调，要放到专门的阻塞线程上。
/// `parent` 是父窗口的 `HWND`（主窗口）；`devmode` 是对话框一开始显示的设置（已经校验过的），没有就用驱动的默认值。
pub fn show_properties(
    parent: Option<isize>,
    printer: &str,
    devmode: Option<&DevMode>,
) -> Result<Option<DevMode>, PrintError> {
    let start = match devmode {
        Some(devmode) => devmode.clone(),
        None => DevMode::default_for(printer)?,
    };
    let parent = parent.map(|handle| HWND(handle as *mut c_void));
    let (outcome, edited) = driver_call(printer, Some(&start), DM_IN_PROMPT.0, parent)?;
    Ok(match outcome {
        Outcome::Confirmed => Some(edited),
        Outcome::Cancelled => None,
    })
}
