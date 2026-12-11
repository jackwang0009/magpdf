//! 按打印设置备好驱动设置：纸张、双面、彩色黑白，以及份数交给驱动还是自己重复。
//! 主进程（预览取纸张尺寸）和任务进程（真正打印）都走这里，两边拿到的是同样的纸张和可打印区域。

use magpdf_ipc::messages::PrintSettings;

use super::caps::capabilities;
use super::devmode::{DevMode, DevModeEdit};
use crate::error::PrintError;

/// 备好的驱动设置，加上自己要重复几份。
#[derive(Debug, Clone)]
pub struct Prepared {
    pub devmode: DevMode,
    /// 驱动不管份数时，这里自己重复送几份；驱动负责份数（或者只有一份）是 1。
    pub software_copies: u32,
}

/// 校验界面交回来的驱动设置（没有就取驱动的默认值），再按打印设置改纸张、双面、彩色黑白。
/// 份数不在这里动，见 [`prepare`]。
pub fn devmode_for_settings(
    printer: &str,
    settings: &PrintSettings,
) -> Result<DevMode, PrintError> {
    let mut devmode = match settings.devmode.as_deref() {
        Some(text) if !text.is_empty() => DevMode::from_untrusted(printer, text)?,
        _ => DevMode::default_for(printer)?,
    };
    devmode.apply(printer, &DevModeEdit::from_settings(settings))?;
    Ok(devmode)
}

/// 在 [`devmode_for_settings`] 的基础上定份数：驱动能打这么多份（`DC_COPIES`），逐份的话还要驱动支持逐份
/// （`DC_COLLATE`），并且驱动把设置接受了、读回来份数对，就交给驱动（`dmCopies`、`dmCollate`）；否则自己重复
/// 送页，驱动设置里的份数改回 1（用户在驱动属性里填的份数不能再乘一遍）。
pub fn prepare(printer: &str, settings: &PrintSettings) -> Result<Prepared, PrintError> {
    let mut devmode = devmode_for_settings(printer, settings)?;
    let copies = settings.copies.max(1);
    if copies > 1 {
        let caps = capabilities(printer, Some(&devmode))?;
        let driver_can = caps.max_copies >= copies && (!settings.collate || caps.collate);
        if driver_can {
            let mut candidate = devmode.clone();
            let edit = DevModeEdit {
                copies: Some(copies),
                collate: Some(settings.collate),
                ..DevModeEdit::default()
            };
            let accepted = candidate.apply(printer, &edit).is_ok()
                && candidate.copies() == copies
                && candidate.collate() == settings.collate;
            if accepted {
                return Ok(Prepared {
                    devmode: candidate,
                    software_copies: 1,
                });
            }
        }
    }
    // 自己重复（或者本来就只有一份）：驱动那边固定成一份。驱动不认这个设置也不要紧，读回来的份数是几就是几，
    // 下面按实际情况算自己要重复的份数。
    let one = DevModeEdit {
        copies: Some(1),
        collate: Some(false),
        ..DevModeEdit::default()
    };
    if devmode.copies() != 1 || devmode.collate() {
        devmode.apply(printer, &one)?;
    }
    let driver_copies = devmode.copies().max(1);
    let software_copies = copies.div_ceil(driver_copies);
    Ok(Prepared {
        devmode,
        software_copies,
    })
}
