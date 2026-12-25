//! 快捷键导入导出（《交互设计》6.8、8）：偏好设置“快捷键”页的“导入…”“导出…”。
//!
//! 文件是 JSON：`{"format": "magpdf-shortcuts", "version": 1, "shortcuts": {命令: [键…]}}`。哪个命令认识、哪个键能用、
//! 撞不撞由界面判断，这里只查文件的样子和长度（和 settings.json 里的快捷键同样的限制，见 [`crate::settings`]），文件
//! 不超过 256 KB。导入的内容只交给界面，点“确定”才经 `settings_set` 存下，这里不改设置。
//!
//! 存到哪里、读哪个文件由系统对话框问，界面给不了路径。测试时设环境变量 [`FILE_ENV`]，两个命令都用它指的文件，不弹
//! 对话框。

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use magpdf_ipc::messages::{ErrorCode, RpcError};
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{State, WebviewWindow};

use crate::app::Shell;
use crate::printing::output_override;
use crate::save_location::{check_location, invalid, single_file};
use crate::settings::{Shortcuts, check_shortcuts};

/// 测试用：设了这个环境变量，导出写到它指的文件、导入读它，不弹对话框。平时不用设。
const FILE_ENV: &str = "MAGPDF_SHORTCUTS_FILE";
/// 文件里的 `format`。
const FORMAT: &str = "magpdf-shortcuts";
/// 写出的、认得的文件版本。
const VERSION: u64 = 1;
/// 导入的文件最大多少字节：200 条命令远小于这个数。
const MAX_BYTES: u64 = 256 * 1024;
/// 导出时默认的文件名。
const DEFAULT_NAME: &str = "MagPDF 快捷键.json";
/// 对话框里列的文件类型。
const FILTER: &str = "快捷键文件";

/// `shortcuts_import` 读出来的内容。
#[derive(Debug, Serialize)]
pub(crate) struct Imported {
    shortcuts: Shortcuts,
}

/// 把 `shortcuts`（对话框里现在的样子）写成文件，返回存到哪里（完整路径）；用户取消返回 `null`。
#[tauri::command]
pub(crate) async fn shortcuts_export(
    window: WebviewWindow,
    shell: State<'_, Shell>,
    shortcuts: Shortcuts,
) -> Result<Option<String>, RpcError> {
    // 导出的文件要能导回来：超出限制的现在就报，不弹框
    check_shortcuts(&shortcuts).map_err(invalid)?;
    let chosen = if let Some(path) = output_override(std::env::var_os(FILE_ENV)) {
        std::path::absolute(&path).map_err(|_| invalid("导出的位置不对"))?
    } else {
        let dialog = rfd::AsyncFileDialog::new()
            .set_title("导出快捷键")
            .add_filter(FILTER, &["json"])
            .set_file_name(DEFAULT_NAME)
            .set_parent(&window);
        let Some(file) = dialog.save_file().await else {
            return Ok(None);
        };
        file.path().to_path_buf()
    };
    let path = single_file(chosen, &["json"])?;
    check_location(&shell.templates, &shell.docs(), &path, true)?;
    write(&path, &shortcuts)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// 读一个快捷键文件交给界面；用户取消返回 `null`。
#[tauri::command]
pub(crate) async fn shortcuts_import(window: WebviewWindow) -> Result<Option<Imported>, RpcError> {
    let path = if let Some(path) = output_override(std::env::var_os(FILE_ENV)) {
        path
    } else {
        let dialog = rfd::AsyncFileDialog::new()
            .set_title("导入快捷键")
            .add_filter(FILTER, &["json"])
            .set_parent(&window);
        let Some(file) = dialog.pick_file().await else {
            return Ok(None);
        };
        file.path().to_path_buf()
    };
    magpdf_diag::scrub::note_private_path(&path);
    Ok(Some(Imported {
        shortcuts: read(&path)?,
    }))
}

/// 写快捷键文件。
fn write(path: &Path, shortcuts: &Shortcuts) -> Result<(), RpcError> {
    let document = json!({ "format": FORMAT, "version": VERSION, "shortcuts": shortcuts });
    let mut bytes = serde_json::to_vec_pretty(&document)
        .map_err(|_| ErrorCode::Internal.error_with("快捷键编不出来"))?;
    bytes.push(b'\n');
    write_atomically(path, &bytes).map_err(|error| {
        RpcError::new(
            ErrorCode::WriteFailed,
            format!("没能写出快捷键文件：{error}"),
        )
    })
}

/// 先写临时文件再改名：写到一半不会留下坏文件，原来的文件要么不动、要么整个换掉。
fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut temp = path.as_os_str().to_owned();
    temp.push(format!(".{}.tmp", std::process::id()));
    let temp = PathBuf::from(temp);
    let written = fs::write(&temp, bytes).and_then(|()| fs::rename(&temp, path));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

/// 读快捷键文件，最多读 [`MAX_BYTES`] 多一个字节。
fn read(path: &Path) -> Result<Shortcuts, RpcError> {
    let failed = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound => RpcError::new(ErrorCode::FileNotFound, "找不到这个文件"),
        _ => RpcError::new(ErrorCode::Internal, format!("读不了这个文件：{error}")),
    };
    let file = fs::File::open(path).map_err(failed)?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(failed)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid("这个文件超过 256 KB，不是 MagPDF 的快捷键文件"));
    }
    parse(&bytes)
}

/// 认快捷键文件：不是这种文件、版本更高、超出限制的都说清楚为什么。
fn parse(bytes: &[u8]) -> Result<Shortcuts, RpcError> {
    let not_ours = || invalid("这不是 MagPDF 的快捷键文件");
    // 记事本存的 UTF-8 开头可能带 BOM
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let value: Value = serde_json::from_slice(bytes).map_err(|_| not_ours())?;
    if value.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(not_ours());
    }
    match value.get("version").and_then(Value::as_u64) {
        Some(VERSION) => {}
        Some(version) if version > VERSION => {
            return Err(invalid(
                "这个快捷键文件是更新版本的 MagPDF 导出的，请先升级 MagPDF 再导入",
            ));
        }
        _ => return Err(not_ours()),
    }
    let shortcuts: Shortcuts = value
        .get("shortcuts")
        .and_then(|shortcuts| serde_json::from_value(shortcuts.clone()).ok())
        .ok_or_else(not_ours)?;
    check_shortcuts(&shortcuts).map_err(invalid)?;
    Ok(shortcuts)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("magpdf-shortcuts-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn shortcuts(entries: &[(&str, &[&str])]) -> Shortcuts {
        entries
            .iter()
            .map(|(command, combos)| {
                let combos = combos.iter().map(|combo| (*combo).to_owned()).collect();
                ((*command).to_owned(), combos)
            })
            .collect()
    }

    fn file_of(shortcuts: Value) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "format": "magpdf-shortcuts",
            "version": 1,
            "shortcuts": shortcuts,
        }))
        .unwrap()
    }

    fn refused(bytes: &[u8]) -> String {
        let error = parse(bytes).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidArgument.code());
        error.message
    }

    #[test]
    fn an_exported_file_reads_back_the_same_and_replaces_the_old_one() {
        let dir = scratch("round-trip");
        let path = dir.join("MagPDF 快捷键.json");
        fs::write(&path, "旧内容").unwrap();
        let given = shortcuts(&[
            ("edit.undo", &["Ctrl+Z", "F4"]),
            ("object.group", &[]),
            ("future.command", &["Ctrl+Alt+F1"]),
        ]);
        write(&path, &given).unwrap();
        let written: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["format"], "magpdf-shortcuts");
        assert_eq!(written["version"], 1);
        assert_eq!(written["shortcuts"]["object.group"], json!([]));
        assert_eq!(read(&path).unwrap(), given);
        // 空的一份也能导出、导回来
        write(&path, &Shortcuts::new()).unwrap();
        assert!(read(&path).unwrap().is_empty());
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["MagPDF 快捷键.json"], "没有留下临时文件");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_write_leaves_no_temporary_file() {
        let dir = scratch("write-fails");
        // 目标是一个非空的文件夹：改名换不上去
        let path = dir.join("占着.json");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("里面的"), "x").unwrap();
        let error = write(&path, &Shortcuts::new()).unwrap_err();
        assert_eq!(error.code, ErrorCode::WriteFailed.code());
        assert!(
            error.message.starts_with("没能写出快捷键文件："),
            "{}",
            error.message
        );
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn files_that_are_not_shortcut_files_are_refused() {
        for bytes in [
            &b""[..],
            b"not json",
            b"[1, 2]",
            br#"{"shortcuts": {}}"#,
            br#"{"format": "other", "version": 1, "shortcuts": {}}"#,
            br#"{"format": "magpdf-shortcuts", "shortcuts": {}}"#,
            br#"{"format": "magpdf-shortcuts", "version": "1", "shortcuts": {}}"#,
            br#"{"format": "magpdf-shortcuts", "version": 0, "shortcuts": {}}"#,
            br#"{"format": "magpdf-shortcuts", "version": 1}"#,
            br#"{"format": "magpdf-shortcuts", "version": 1, "shortcuts": ["Ctrl+Z"]}"#,
            br#"{"format": "magpdf-shortcuts", "version": 1, "shortcuts": {"edit.undo": "Ctrl+Z"}}"#,
            br#"{"format": "magpdf-shortcuts", "version": 1, "shortcuts": {"edit.undo": [1]}}"#,
        ] {
            assert_eq!(
                refused(bytes),
                "这不是 MagPDF 的快捷键文件",
                "{}",
                String::from_utf8_lossy(bytes)
            );
        }
        let newer = br#"{"format": "magpdf-shortcuts", "version": 2, "shortcuts": {}}"#;
        assert!(refused(newer).contains("更新版本"));
    }

    #[test]
    fn entries_over_the_limits_are_refused_with_the_reason() {
        let too_many: serde_json::Map<String, Value> =
            (0..201).map(|i| (format!("c{i}"), json!([]))).collect();
        for (given, said) in [
            (Value::Object(too_many), "最多记 200 条命令"),
            (json!({ ("a".repeat(65)): [] }), "命令编号不对"),
            (json!({ "bad key": [] }), "命令编号不对"),
            (
                json!({ "edit.undo": ["1", "2", "3", "4", "5"] }),
                "最多记 4 个",
            ),
            (json!({ "edit.undo": [""] }), "1 到 32 个字符"),
            (json!({ "edit.undo": ["x".repeat(33)] }), "1 到 32 个字符"),
            (json!({ "edit.undo": ["Ctrl+\n"] }), "控制字符"),
        ] {
            let message = refused(&file_of(given.clone()));
            assert!(message.contains(said), "{given}：{message}");
        }
    }

    #[test]
    fn a_byte_order_mark_and_unknown_keys_are_accepted() {
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(
            br#"{"format":"magpdf-shortcuts","version":1,"shortcuts":{"edit.undo":["F4"]},"extra":1}"#,
        );
        assert_eq!(parse(&bytes).unwrap(), shortcuts(&[("edit.undo", &["F4"])]));
    }

    #[test]
    fn a_file_over_256_kb_is_refused_and_the_largest_export_fits() {
        let dir = scratch("size");
        let path = dir.join("大.json");
        let mut bytes = file_of(json!({}));
        bytes.resize(usize::try_from(MAX_BYTES).unwrap() + 1, b' ');
        fs::write(&path, &bytes).unwrap();
        let error = read(&path).unwrap_err();
        assert!(error.message.contains("256 KB"), "{}", error.message);
        bytes.truncate(usize::try_from(MAX_BYTES).unwrap());
        fs::write(&path, &bytes).unwrap();
        assert!(read(&path).unwrap().is_empty());

        // 最大的一份：200 条命令、编号 64 个字符、每条 4 个 32 个 4 字节字符的组合键
        let largest: Shortcuts = (0..200)
            .map(|i| {
                let command = format!("{}{i:03}", "c".repeat(61));
                (command, vec!["𠀀".repeat(32); 4])
            })
            .collect();
        write(&path, &largest).unwrap();
        assert_eq!(read(&path).unwrap(), largest);

        let missing = read(&dir.join("没有.json")).unwrap_err();
        assert_eq!(missing.code, ErrorCode::FileNotFound.code());
        fs::remove_dir_all(&dir).unwrap();
    }
}
