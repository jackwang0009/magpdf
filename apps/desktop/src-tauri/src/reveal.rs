//! 在资源管理器里选中一个文件（诊断包、导出的图片的“打开所在文件夹”），用默认程序打开一个文件（用户手册）。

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

/// 用系统默认的程序打开 `path`（HTML 就是默认浏览器），和在资源管理器里双击一样。
#[cfg(windows)]
pub(crate) fn with_default_program(path: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // 引号括住整个路径：路径里有空格、逗号时资源管理器才不会拆开
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("\"{}\"", path.display()))
        .spawn()
        .map(|_| ())
}

#[cfg(not(windows))]
pub(crate) fn with_default_program(_path: &Path) -> std::io::Result<()> {
    Err(std::io::Error::other("只有 Windows 上才能这样打开"))
}
