//! 在资源管理器里选中一个文件（诊断包、导出的图片的“打开所在文件夹”）。

use std::path::Path;

/// 打开资源管理器，选中 `path`。
#[cfg(windows)]
pub(crate) fn in_explorer(path: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // `/select,"路径"`：资源管理器自己解析这一整条参数，所以用 raw_arg，不让 Rust 再转义一遍
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", path.display()))
        .spawn()
        .map(|_| ())
}

#[cfg(not(windows))]
pub(crate) fn in_explorer(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::other("只有 Windows 上才有资源管理器"))
}
