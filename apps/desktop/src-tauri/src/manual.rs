//! 帮助 >「用户手册」：用系统默认浏览器打开程序旁边的 `user-manual.html`（安装包带上，打包时
//! `scripts/generate-manual.mjs` 由 `docs/用户手册.md` 生成）。路径写死在主进程里，界面不传任何路径。

use std::path::Path;

use magpdf_ipc::messages::{ErrorCode, RpcError};

use crate::{diagnostics, reveal};

/// 安装目录里手册的文件名。
const MANUAL_FILE: &str = "user-manual.html";

/// 打开程序旁边的用户手册。没有这个文件（开发版）时报“没有找到用户手册”。
#[tauri::command]
pub(crate) fn open_manual() -> Result<(), RpcError> {
    open_in(
        diagnostics::exe_dir().as_deref(),
        reveal::with_default_program,
    )
}

/// 打开 `dir` 里的手册；`open` 是“用默认程序打开”（测试里换掉，不真的开浏览器）。
fn open_in(
    dir: Option<&Path>,
    open: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<(), RpcError> {
    let path = dir
        .map(|dir| dir.join(MANUAL_FILE))
        .filter(|path| path.is_file())
        .ok_or_else(|| RpcError::new(ErrorCode::FileNotFound, "没有找到用户手册"))?;
    open(&path)
        .map_err(|error| RpcError::new(ErrorCode::Internal, format!("打不开用户手册：{error}")))
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    #[test]
    fn the_manual_beside_the_program_is_opened() {
        let dir = std::env::temp_dir().join(format!("magpdf-manual-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let manual = dir.join(MANUAL_FILE);
        std::fs::write(&manual, "<!doctype html>").unwrap();
        let opened = RefCell::new(Vec::new());
        open_in(Some(&dir), |path| {
            opened.borrow_mut().push(path.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(*opened.borrow(), [manual]);
        let error = open_in(Some(&dir), |_| Err(std::io::Error::other("没有浏览器"))).unwrap_err();
        assert_eq!(error.code, ErrorCode::Internal.code());
        assert_eq!(error.message, "打不开用户手册：没有浏览器");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn without_the_file_nothing_is_opened_and_the_user_is_told() {
        let empty = std::env::temp_dir().join(format!("magpdf-no-manual-{}", std::process::id()));
        for dir in [None, Some(empty.as_path())] {
            let error = open_in(dir, |_| panic!("不该打开任何东西")).unwrap_err();
            assert_eq!(error.code, ErrorCode::FileNotFound.code());
            assert_eq!(error.message, "没有找到用户手册");
        }
    }
}
