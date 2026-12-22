//! 上次没有正常退出时留下的恢复文件（方案 9.3 第 3 条，《交互设计》6.9“崩溃恢复”）。
//!
//! 每次运行的恢复文件按主进程的 PID 分开（`recovery/session-<PID>.json`），正常退出时删掉。主进程被强制
//! 结束、崩溃或者断电时它会留下来。下次启动时把这些文件找出来，列出当时开着的文档，用户选了之后重新打开，
//! 不管选不选都把文件删掉。还在运行的 MagPDF（另一个窗口）的恢复文件不算。
//!
//! 有没保存的修改的文档，引擎每隔一段时间把它完整写一份自动备份（`session-<PID>-…pdf`，记在恢复文件里）。
//! 有备份的从备份重新打开（没保存的修改最多丢最近一个间隔的），没有的重新打开磁盘上的文件。
//! 重新打开了的那几份备份不删：它们记进了这一次运行的恢复文件，这次的备份写出来、存好或者关掉时才删；
//! 别的备份（没选的、恢复文件里没记上的）答复之后就删。
//!
//! 有打开密码的（[`crate::password`]）要用户输了密码才打得开，引擎的恢复文件里还没有它。这种文档有备份的（或者
//! 是草稿的），主进程另记进自己的恢复清单 `held-<PID>-<时刻>.json`（[`HeldList`]），取消密码、关掉程序都不删备份，
//! 下次启动照样列出来；打开成了才从清单里去掉。

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::SystemTime;

use serde::Serialize;
use serde_json::{Value, json};

/// 一份可以恢复的文档。`id` 只在这一次运行里有效。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverableDocument {
    pub id: String,
    /// 文件名（不带目录），对话框里显示
    pub name: String,
    /// 恢复文件最后一次写入的时间，Unix 毫秒
    pub modified_ms: u64,
    /// 有没保存的修改的自动备份：从它重新打开，修改还在
    pub unsaved: bool,
    #[serde(skip)]
    pub path: PathBuf,
    #[serde(skip)]
    pub snapshot: Option<PathBuf>,
}

/// 启动时找到的、上次留下的恢复文件和里面的文档。
#[derive(Debug, Default)]
pub struct Leftover {
    pub files: Vec<PathBuf>,
    pub documents: Vec<RecoverableDocument>,
    /// 这些会话留下的全部自动备份（恢复文件里记的，加上以会话名开头、没来得及记上的）。
    pub snapshots: Vec<PathBuf>,
}

/// 找 `dir` 里别的会话留下的恢复文件。`current` 是本次运行自己的那一份；`alive` 判断某个 PID 是不是一个
/// 还在运行的 MagPDF。同一份文档出现在好几个文件里时只列一次，用最近的时间；磁盘上已经没有的文件不列。
pub fn scan(dir: &Path, current: &Path, alive: impl Fn(u32) -> bool) -> Leftover {
    let mut leftover = Leftover::default();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return leftover;
    };
    let mut found: Vec<(PathBuf, u64)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path == current {
            continue;
        }
        let Some((pid, held)) = owner(&path) else {
            continue;
        };
        // 这时自己还没写过恢复清单：PID 和自己一样的清单是以前的进程留下的
        if alive(pid) && !(held && pid == std::process::id()) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        found.push((path, modified));
    }
    found.sort_by_key(|(_, modified)| std::cmp::Reverse(*modified));
    for (file, written) in found {
        leftover.snapshots.extend(stray_snapshots(&file));
        for entry in entries_in(&file) {
            let doc = entry.path;
            let snapshot = entry.snapshot.filter(|s| s.is_file());
            let modified = entry.modified_ms.unwrap_or(written);
            if let Some(snapshot) = &snapshot
                && !leftover.snapshots.contains(snapshot)
            {
                leftover.snapshots.push(snapshot.clone());
            }
            let known = leftover
                .documents
                .iter_mut()
                .find(|d| d.path.as_os_str().eq_ignore_ascii_case(doc.as_os_str()));
            if let Some(known) = known {
                // 新的那一份没有备份、旧的有（比如密码框点了取消，之后又直接打开过）：按有备份的列，不然答复
                // 之后那份备份就被删了
                if known.snapshot.is_none() && snapshot.is_some() {
                    known.unsaved = true;
                    known.modified_ms = modified;
                    known.snapshot = snapshot;
                }
                continue;
            }
            if !doc.is_file() {
                continue;
            }
            let name = doc
                .file_name()
                .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
            leftover.documents.push(RecoverableDocument {
                id: leftover.documents.len().to_string(),
                name,
                modified_ms: modified,
                unsaved: snapshot.is_some(),
                path: doc,
                snapshot,
            });
        }
        leftover.files.push(file);
    }
    leftover
}

/// 和恢复文件 `session-<PID>.json` 同目录、以 `session-<PID>-` 开头的 `.pdf`：那一次运行写的自动备份。
pub fn stray_snapshots(file: &Path) -> Vec<PathBuf> {
    let (Some(dir), Some(stem)) = (file.parent(), file.file_stem().and_then(|s| s.to_str())) else {
        return Vec::new();
    };
    let prefix = format!("{stem}-");
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(&prefix) && n.ends_with(".pdf"))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 恢复文件是谁写的：`session-<PID>.json`（引擎写的）或者 `held-<PID>-<时刻>.json`（主进程的恢复清单，
/// 第二项为真）。
fn owner(path: &Path) -> Option<(u32, bool)> {
    let name = path.file_name()?.to_str()?.strip_suffix(".json")?;
    if let Some(pid) = name.strip_prefix("session-") {
        return Some((pid.parse().ok()?, false));
    }
    let (pid, stamp) = name.strip_prefix("held-")?.split_once('-')?;
    stamp.parse::<u128>().ok()?;
    Some((pid.parse().ok()?, true))
}

/// 恢复文件里记的一份文档。
struct Entry {
    path: PathBuf,
    snapshot: Option<PathBuf>,
    /// 只有主进程的恢复清单记着：原来那份恢复记录的时间（Unix 毫秒）。
    modified_ms: Option<u64>,
}

/// 读不了、格式不对的当作没有文档（文件照样删）。
fn entries_in(file: &Path) -> Vec<Entry> {
    let Some(state) = std::fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return Vec::new();
    };
    state["docs"]
        .as_array()
        .map(|docs| {
            docs.iter()
                .filter_map(|doc| {
                    Some(Entry {
                        path: PathBuf::from(doc["path"].as_str()?),
                        snapshot: doc["snapshot"].as_str().map(PathBuf::from),
                        modified_ms: doc["modifiedMs"].as_u64(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 恢复文件里记的文档路径和它的自动备份。
pub fn documents_in(file: &Path) -> Vec<(PathBuf, Option<PathBuf>)> {
    entries_in(file)
        .into_iter()
        .map(|entry| (entry.path, entry.snapshot))
        .collect()
}

/// 主进程的恢复清单里的一项：要密码、还没打开的文档和它的自动备份。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    pub path: PathBuf,
    pub snapshot: Option<PathBuf>,
    /// 原来那份恢复记录的时间（Unix 毫秒），“上次没有正常退出”的框里显示它。
    pub modified_ms: u64,
}

/// 主进程的恢复清单（见本模块开头）。清单空了就删掉文件。
pub struct HeldList {
    file: PathBuf,
    entries: Mutex<Vec<Held>>,
}

impl HeldList {
    /// 这一次运行的清单，写在恢复文件的目录 `dir` 里。
    pub fn new(dir: &Path) -> Self {
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        Self {
            file: dir.join(format!("held-{}-{stamp}.json", std::process::id())),
            entries: Mutex::new(Vec::new()),
        }
    }

    /// 记下一份（同一个文件记过了就换掉）。写不进磁盘时返回错误：调用的人别删原来的恢复文件。
    pub fn hold(&self, held: Held) -> io::Result<()> {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries.retain(|e| {
            !e.path
                .as_os_str()
                .eq_ignore_ascii_case(held.path.as_os_str())
        });
        entries.push(held);
        self.write(&entries)
    }

    /// 打开成了：从清单里去掉。
    pub fn release(&self, path: &Path) -> io::Result<()> {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let before = entries.len();
        entries.retain(|e| !e.path.as_os_str().eq_ignore_ascii_case(path.as_os_str()));
        if entries.len() == before {
            return Ok(());
        }
        self.write(&entries)
    }

    /// 清单里记着的备份：退出时不能删。
    pub fn snapshots(&self) -> Vec<PathBuf> {
        self.entries
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .filter_map(|e| e.snapshot.clone())
            .collect()
    }

    /// 写临时文件后替换，避免写到一半被杀留下半个文件。
    fn write(&self, entries: &[Held]) -> io::Result<()> {
        if entries.is_empty() {
            return match std::fs::remove_file(&self.file) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        }
        let docs: Vec<Value> = entries
            .iter()
            .map(|e| {
                json!({
                    "path": e.path.to_string_lossy(),
                    "snapshot": e.snapshot.as_ref().map(|s| s.to_string_lossy()),
                    "modifiedMs": e.modified_ms,
                })
            })
            .collect();
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&json!({ "docs": docs }))?)?;
        std::fs::rename(&tmp, &self.file)
    }
}

/// 这个 PID 现在是不是一个 MagPDF 主进程（可执行文件名和本程序的一样）。PID 被别的程序复用了不算。
pub fn is_running_magpdf(pid: u32) -> bool {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;

    let Some(own) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.file_name().map(|n| n.to_os_string()))
    else {
        return false;
    };
    // SAFETY: 只查询进程的可执行文件名；句柄用完就关。
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut buf = [0u16; 1024];
        let mut len = u32::try_from(buf.len()).unwrap_or(0);
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok {
            return false;
        }
        let image = PathBuf::from(String::from_utf16_lossy(&buf[..len as usize]));
        image
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(&own))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, docs: &[&Path]) -> PathBuf {
        let path = dir.join(name);
        let docs: Vec<Value> = docs
            .iter()
            .map(|d| serde_json::json!({ "path": d.to_string_lossy(), "pageId": 0 }))
            .collect();
        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({ "docs": docs })).unwrap(),
        )
        .unwrap();
        path
    }

    #[test]
    fn leftover_sessions_list_existing_documents_once() {
        let dir = std::env::temp_dir().join(format!("magpdf-leftover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.pdf");
        let b = dir.join("b.pdf");
        std::fs::write(&a, b"%PDF").unwrap();
        std::fs::write(&b, b"%PDF").unwrap();
        let gone = dir.join("gone.pdf");

        let current = write(&dir, "session-1.json", &[&a]);
        let crashed = write(&dir, "session-2.json", &[&a, &gone]);
        let older = write(&dir, "session-3.json", &[&b, &a]);
        let running = write(&dir, "session-4.json", &[&b]);
        std::fs::write(dir.join("notes.json"), b"{}").unwrap();
        std::fs::write(dir.join("session-5.json"), b"not json").unwrap();

        let found = scan(&dir, &current, |pid| pid == 4);
        let names: Vec<&str> = found.documents.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names.contains(&"a.pdf") && names.contains(&"b.pdf"));
        assert!(!found.files.contains(&current), "本次运行自己的不算");
        assert!(!found.files.contains(&running), "还在运行的 MagPDF 的不算");
        assert!(found.files.contains(&crashed) && found.files.contains(&older));
        assert!(
            found.files.contains(&dir.join("session-5.json")),
            "坏掉的文件也要删"
        );
        assert!(!found.files.contains(&dir.join("notes.json")));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn automatic_backups_are_listed_and_collected_for_cleanup() {
        let dir = std::env::temp_dir().join(format!("magpdf-leftover-bk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.pdf");
        let b = dir.join("b.pdf");
        std::fs::write(&a, b"%PDF").unwrap();
        std::fs::write(&b, b"%PDF").unwrap();
        let backup = dir.join("session-7-900-doc1.pdf");
        let stray = dir.join("session-7-900-doc2.pdf");
        std::fs::write(&backup, b"%PDF").unwrap();
        std::fs::write(&stray, b"%PDF").unwrap();
        let docs = serde_json::json!({ "docs": [
            { "path": a.to_string_lossy(), "snapshot": backup.to_string_lossy() },
            { "path": b.to_string_lossy(), "snapshot": dir.join("session-7-900-doc9.pdf").to_string_lossy() },
        ]});
        std::fs::write(
            dir.join("session-7.json"),
            serde_json::to_vec(&docs).unwrap(),
        )
        .unwrap();

        let found = scan(&dir, &dir.join("session-1.json"), |_| false);
        let by_name = |name: &str| found.documents.iter().find(|d| d.name == name).unwrap();
        assert!(by_name("a.pdf").unsaved);
        assert_eq!(by_name("a.pdf").snapshot.as_deref(), Some(backup.as_path()));
        assert!(
            !by_name("b.pdf").unsaved,
            "记的备份已经没了：只能打开磁盘上的"
        );
        assert!(found.snapshots.contains(&backup) && found.snapshots.contains(&stray));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("magpdf-held-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_held_backup_is_listed_again_with_its_original_time() {
        let dir = scratch("listed");
        let doc = dir.join("提单.pdf");
        std::fs::write(&doc, b"%PDF").unwrap();
        let backup = dir.join("session-7-900-doc1.pdf");
        std::fs::write(&backup, b"%PDF").unwrap();
        let held = HeldList::new(&dir);
        held.hold(Held {
            path: doc.clone(),
            snapshot: Some(backup.clone()),
            modified_ms: 1_234,
        })
        .unwrap();
        assert_eq!(held.snapshots(), std::slice::from_ref(&backup));

        // 写它的进程还在运行时不列；别的进程留下的列出来，时间还是原来那一次的
        let other = dir.join("held-4000000000-1.json");
        std::fs::rename(&held.file, &other).unwrap();
        let running = scan(&dir, &dir.join("session-1.json"), |pid| {
            pid == 4_000_000_000
        });
        assert!(running.documents.is_empty() && running.files.is_empty());
        let found = scan(&dir, &dir.join("session-1.json"), |_| false);
        assert_eq!(found.files, [other]);
        assert_eq!(found.documents.len(), 1);
        assert!(found.documents[0].unsaved);
        assert_eq!(found.documents[0].modified_ms, 1_234);
        assert_eq!(
            found.documents[0].snapshot.as_deref(),
            Some(backup.as_path())
        );
        assert!(found.snapshots.contains(&backup));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_held_list_left_by_an_earlier_process_with_this_pid_is_still_found() {
        let dir = scratch("same-pid");
        let doc = dir.join("a.pdf");
        std::fs::write(&doc, b"%PDF").unwrap();
        HeldList::new(&dir)
            .hold(Held {
                path: doc,
                snapshot: None,
                modified_ms: 1,
            })
            .unwrap();
        let own = std::process::id();
        let found = scan(&dir, &dir.join("session-1.json"), |pid| pid == own);
        assert_eq!(found.documents.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn releasing_the_last_entry_removes_the_list() {
        let dir = scratch("release");
        let held = HeldList::new(&dir);
        let entry = |name: &str| Held {
            path: dir.join(name),
            snapshot: Some(dir.join(format!("{name}.backup.pdf"))),
            modified_ms: 1,
        };
        held.hold(entry("a.pdf")).unwrap();
        held.hold(entry("b.pdf")).unwrap();
        held.hold(entry("A.PDF")).unwrap();
        assert_eq!(
            entries_in(&held.file).len(),
            2,
            "同一个文件（大小写不同）只记一次"
        );
        held.release(&dir.join("a.pdf")).unwrap();
        assert_eq!(documents_in(&held.file).len(), 1);
        held.release(&dir.join("nothing.pdf")).unwrap();
        held.release(&dir.join("b.pdf")).unwrap();
        assert!(!held.file.exists());
        assert!(held.snapshots().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_later_record_without_a_backup_does_not_hide_an_older_backup() {
        let dir = scratch("merge");
        let doc = dir.join("a.pdf");
        std::fs::write(&doc, b"%PDF").unwrap();
        let backup = dir.join("session-2-900-doc1.pdf");
        std::fs::write(&backup, b"%PDF").unwrap();
        std::fs::write(
            dir.join("held-2-5.json"),
            serde_json::to_vec(&json!({ "docs": [
                { "path": doc.to_string_lossy(), "snapshot": backup.to_string_lossy(), "modifiedMs": 5 },
            ]}))
            .unwrap(),
        )
        .unwrap();
        // 后写的这一份更新，没有备份
        std::thread::sleep(std::time::Duration::from_millis(20));
        write(&dir, "session-3.json", &[&doc]);
        let found = scan(&dir, &dir.join("session-1.json"), |_| false);
        assert_eq!(found.documents.len(), 1);
        assert_eq!(
            found.documents[0].snapshot.as_deref(),
            Some(backup.as_path())
        );
        assert_eq!(found.documents[0].modified_ms, 5);
        assert_eq!(found.files.len(), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn this_process_counts_as_a_running_magpdf_only_by_its_own_name() {
        assert!(is_running_magpdf(std::process::id()));
        assert!(!is_running_magpdf(u32::MAX));
    }
}
