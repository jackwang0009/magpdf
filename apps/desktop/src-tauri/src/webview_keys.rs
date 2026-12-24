//! 关掉 WebView2 自带的浏览器快捷键（`AreBrowserAcceleratorKeysEnabled`）。
//!
//! 默认是开着的：F5、Ctrl+R 会把整个界面刷新一遍（文档会自动接回来，选区、参考线、开着的对话框就没了），Ctrl+F、
//! Ctrl+P 弹浏览器自己的查找、打印。画布上按的键界面自己拦得住，焦点在对话框、输入框里时拦不全，所以从根上关掉。
//! 关了以后这些键照样发给页面，软件自己的快捷键不受影响；输入框里的复制、粘贴、撤销、全选也不受影响。
//! wry 有这个开关，Tauri 没有留口子，只能窗口建好以后自己设。
//!
//! 开发版不关：调界面时要用 F5、F12。

use tauri::WebviewWindow;
use tauri::webview::PlatformWebview;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
use windows::core::Interface;

/// 窗口建好之后调。设不成只记日志，不影响使用。
pub(crate) fn disable_browser_keys(window: &WebviewWindow) {
    if cfg!(debug_assertions) {
        return;
    }
    let sent = window.with_webview(|webview| {
        if let Err(error) = disable(&webview) {
            tracing::warn!("关不掉浏览器自带的快捷键：{error}");
        }
    });
    if let Err(error) = sent {
        tracing::warn!("关不掉浏览器自带的快捷键：{error}");
    }
}

fn disable(webview: &PlatformWebview) -> windows::core::Result<()> {
    // SAFETY: 在窗口线程上（`with_webview` 的回调里）调 WebView2 的 COM 接口；接口指针来自 Tauri，有效。
    unsafe {
        let settings = webview.controller().CoreWebView2()?.Settings()?;
        settings
            .cast::<ICoreWebView2Settings3>()?
            .SetAreBrowserAcceleratorKeysEnabled(false)
    }
}
