//! 自己建主窗口用的 WebView2 环境，只为打开一个开关：`IsCustomCrashReportingEnabled`。
//!
//! 不打开时，WebView2 自己崩溃后会按 Windows 的诊断设置把崩溃转储发给微软，转储里可能有客户文档的片段。打开后转储
//! 只留在本机（WebView2 数据目录的 `EBWebView\Crashpad\reports`），和“软件不联网、不上传任何东西”一致
//! （方案 13.4、《隐私声明》）。MagPDF 不读这些转储，也不放进诊断包。
//!
//! wry 和 Tauri 没有给这个开关留口子，只能传一个建好的环境进去。传了环境，wry 就不再用自己的浏览器参数、数据目录
//! 和界面语言，所以这里照 wry 0.57 的 `create_environment` 原样给一遍；升级 wry 时要对一下那边有没有加新的。

use std::path::Path;
use std::sync::mpsc;

use anyhow::{Context, Result};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Environment,
    ICoreWebView2EnvironmentOptions,
};
use webview2_com::{
    CoreWebView2EnvironmentOptions, CreateCoreWebView2EnvironmentCompletedHandler, wait_with_pump,
};
use windows::Win32::Foundation::{E_POINTER, E_UNEXPECTED};
use windows::Win32::Globalization::{
    GetUserDefaultUILanguage, LCIDToLocaleName, LOCALE_ALLOW_NEUTRAL_NAMES,
};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
use windows::core::{Error, HSTRING, PCWSTR};

/// wry 默认传给 WebView2 的参数：关掉 Edge 自带的界面和 SmartScreen（它会把访问的地址发给微软）。
const DEFAULT_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

/// 区域名最长多少个 UTF-16 单元，含结尾的 0（Windows 的 `LOCALE_NAME_MAX_LENGTH`）。
const LOCALE_NAME_MAX: usize = 85;

/// 传给 WebView2 的命令行参数。给了调试端口就打开远程调试，只有测试会给。
fn browser_args(debug_port: Option<u16>) -> String {
    match debug_port {
        Some(port) => format!("{DEFAULT_ARGS} --remote-debugging-port={port}"),
        None => DEFAULT_ARGS.to_owned(),
    }
}

/// 当前用户的 Windows 界面语言（`zh-CN`）；取不到时是空的，WebView2 自己决定。
fn ui_language() -> String {
    let mut name = [0u16; LOCALE_NAME_MAX];
    // SAFETY: 没有参数，只读当前用户的设置。
    let language = unsafe { GetUserDefaultUILanguage() };
    // SAFETY: `name` 是有效的可写缓冲区，长度由切片带过去。
    let length = unsafe {
        LCIDToLocaleName(
            u32::from(language),
            Some(&mut name),
            LOCALE_ALLOW_NEUTRAL_NAMES,
        )
    };
    // 返回的长度含结尾的 0，失败时是 0
    let length = usize::try_from(length).unwrap_or(0).saturating_sub(1);
    String::from_utf16_lossy(&name[..length.min(LOCALE_NAME_MAX)])
}

/// 环境的选项：崩溃转储不外发，其余和 wry 的一样。
fn options(debug_port: Option<u16>) -> ICoreWebView2EnvironmentOptions {
    let options = CoreWebView2EnvironmentOptions::default();
    // SAFETY: `options` 是刚建的，还没有交给别人，没有别的引用在读写它的字段。
    unsafe {
        options.set_is_custom_crash_reporting_enabled(true);
        options.set_additional_browser_arguments(browser_args(debug_port));
        options.set_language(ui_language());
    }
    options.into()
}

/// 建环境，在窗口线程上调。`data_dir` 是 WebView2 放数据的目录，没有就让它用默认的。
///
/// 等的时候会处理这个线程的窗口消息，和 wry 自己建环境时一样。
pub(crate) fn create(
    data_dir: Option<&Path>,
    debug_port: Option<u16>,
) -> Result<ICoreWebView2Environment> {
    let data_dir = data_dir.map(HSTRING::from).unwrap_or_default();
    let options = options(debug_port);
    let (tx, rx) = mpsc::channel();
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |error_code, environment| {
            let created =
                error_code.and_then(|()| environment.ok_or_else(|| Error::from(E_POINTER)));
            tx.send(created).map_err(|_| Error::from(E_UNEXPECTED))
        },
    ));
    // SAFETY: 窗口线程要是单线程套间，WebView2 才肯建环境；已经初始化过时返回 S_FALSE，不影响。线程一直用到程序
    // 退出，不配对反初始化（wry 也是这样）。传给 WebView2 的字符串和接口在调用期间都有效。
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &data_dir, &options, &handler)
    }
    .context("WebView2 环境没有建起来")?;
    wait_with_pump(rx)
        .context("等不到 WebView2 环境")?
        .context("WebView2 环境没有建起来")
}

#[cfg(test)]
mod tests {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2EnvironmentOptions3;
    use webview2_com::take_pwstr;
    use windows::core::{BOOL, Interface, PWSTR};

    use super::*;

    #[test]
    fn crash_dumps_of_the_webview_stay_on_this_computer() {
        let options: ICoreWebView2EnvironmentOptions3 = options(None).cast().unwrap();
        let mut enabled = BOOL(0);
        // SAFETY: `enabled` 是有效的输出指针。
        unsafe { options.IsCustomCrashReportingEnabled(&mut enabled) }.unwrap();
        assert!(enabled.as_bool());
    }

    #[test]
    fn the_browser_arguments_reach_the_options() {
        let options = options(Some(9222));
        let mut text = PWSTR::null();
        // SAFETY: `text` 是有效的输出指针，取到的字符串由 `take_pwstr` 释放。
        unsafe { options.AdditionalBrowserArguments(&mut text) }.unwrap();
        assert_eq!(
            take_pwstr(text),
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=9222"
        );
    }

    #[test]
    fn the_debug_port_is_closed_unless_asked_for() {
        assert!(!browser_args(None).contains("remote-debugging"));
        assert!(browser_args(None).contains("msSmartScreenProtection"));
    }

    #[test]
    fn the_ui_language_is_a_plain_locale_name() {
        let language = ui_language();
        assert!(!language.is_empty());
        assert!(
            language
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-'),
            "{language:?}"
        );
    }
}
