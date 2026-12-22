//! 任务进程写结果文件：先写同目录的临时文件（`<目标文件名>.<任务进程号>.part`），写完整了才换成目标名；出错时
//! 删掉临时文件。任务被结束时只会留下临时文件（主进程照着文件名和进程号删掉），不会留下半个结果。导出图片、优化
//! 保存都用它。

use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 写一个结果文件：先写同目录的临时文件，写完整了换成目标名；出错时删掉临时文件。`replace` 时原有的同名文件换掉，
/// 否则同名文件在就返回 [`io::ErrorKind::AlreadyExists`]。
pub fn write_file(
    target: &Path,
    replace: bool,
    write: impl FnOnce(&mut BufWriter<File>) -> io::Result<()>,
) -> io::Result<()> {
    let (temp, file) = create_temp(target)?;
    let result = (|| {
        let mut out = BufWriter::new(file);
        write(&mut out)?;
        out.flush()?;
        drop(out);
        publish(&temp, target, replace)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// 在目标旁边新建临时文件 `<目标文件名>.<进程号>.part`（占着了就再加个序号）。
fn create_temp(target: &Path) -> io::Result<(PathBuf, File)> {
    let name = target
        .file_name()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidFilename))?;
    let pid = std::process::id();
    let mut attempt = 0;
    loop {
        let mut temp = name.to_os_string();
        temp.push(if attempt == 0 {
            format!(".{pid}.part")
        } else {
            format!(".{pid}-{attempt}.part")
        });
        let temp = target.with_file_name(temp);
        match OpenOptions::new().write(true).create_new(true).open(&temp) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && attempt < 100 => {
                attempt += 1;
            }
            opened => return opened.map(|file| (temp, file)),
        }
    }
}

/// 临时文件换成目标名。
fn publish(temp: &Path, target: &Path, replace: bool) -> io::Result<()> {
    if replace {
        return rename(temp, target);
    }
    // 先占住名字（已经有同名文件就失败），再把临时文件换上来
    drop(
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?,
    );
    rename(temp, target).inspect_err(|_| {
        let _ = std::fs::remove_file(target);
    })
}

/// 改名。杀毒软件、索引服务可能正好开着刚写的文件，稍等再试几次。
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(error) if attempt < 10 && is_busy(&error) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
            done => return done,
        }
    }
}

fn is_busy(error: &io::Error) -> bool {
    // 32、33：Windows 的共享冲突、锁冲突
    error.kind() == io::ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(32 | 33))
}

/// 写不进去的原因，说成用户能照着办的话。
pub fn explain(error: &io::Error) -> String {
    if matches!(error.raw_os_error(), Some(32 | 33)) {
        return "文件正被别的程序占用".to_owned();
    }
    match error.kind() {
        io::ErrorKind::PermissionDenied => {
            "没有权限写到这里，或者同名的文件是只读的、正被别的程序打开".to_owned()
        }
        io::ErrorKind::StorageFull => "磁盘空间不够".to_owned(),
        io::ErrorKind::NotFound => "要存进去的文件夹不在了".to_owned(),
        io::ErrorKind::ReadOnlyFilesystem => "这个磁盘是只读的".to_owned(),
        io::ErrorKind::InvalidFilename => "文件名不能用（可能太长了）".to_owned(),
        io::ErrorKind::AlreadyExists => "已经有同名的文件了，没有覆盖它".to_owned(),
        _ => error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_batch_never_replaces_a_file_that_is_already_there() {
        let dir = std::env::temp_dir().join(format!("magpdf-export-write-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("图.png");
        let write = |replace, text: &str| {
            write_file(&target, replace, |out| out.write_all(text.as_bytes()))
        };
        write(false, "first").unwrap();
        let error = write(false, "second").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "first");
        write(true, "third").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "third");
        // 写到一半出错：目标不动，临时文件删掉
        let error = write_file(&target, true, |out| {
            out.write_all(b"half")?;
            Err(io::Error::from(io::ErrorKind::StorageFull))
        })
        .unwrap_err();
        assert_eq!(explain(&error), "磁盘空间不够");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "third");
        let left: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["图.png"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
