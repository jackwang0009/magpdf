//! 导出诊断包（方案 13.4）：把说明、系统信息、日志、崩溃转储（、用户勾选了的当前文档）打成一个 zip。
//!
//! 在主进程里做，不经过引擎：引擎起不来的时候也要能导出。
//!
//! - 文件名按 UTF-8 标志写（`zip` 对非 ASCII 的名字自动置第 11 位），资源管理器里中文名正常显示；
//! - 先写 `<目标>.part` 再改名，写到一半失败不留下半截的包；
//! - 日志在放进包之前再过一遍 [`Scrubber`]：写日志的时候没登记的私密串（后来才打开的文档）也能换掉；
//! - 崩溃转储原样放进去（不是文字，换不了），靠 `crash` 模块的转储类型保证里面没有堆内存和用户路径。

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use zip::write::{SimpleFileOptions, ZipWriter};
use zip::{CompressionMethod, DateTime};

use crate::scrub::Scrubber;
use crate::sysinfo::human_bytes;

/// 包里的说明文件名。
pub const README_NAME: &str = "说明.txt";
/// 包里的系统信息文件名。
pub const SYSTEM_INFO_NAME: &str = "系统信息.txt";
/// 包里放日志的文件夹。
pub const LOGS_FOLDER: &str = "logs";
/// 包里放崩溃转储的文件夹。
pub const DUMPS_FOLDER: &str = "dumps";
/// 包里放文档的文件夹（用户勾选了“附上当前文档”才有内容）。
pub const DOCUMENT_FOLDER: &str = "文档";

/// 导出诊断包时出的错。
#[derive(Debug, thiserror::Error)]
pub enum BundleError {
    #[error("写诊断包失败：{0}")]
    Io(#[from] io::Error),
    #[error("压缩诊断包失败：{0}")]
    Zip(#[from] zip::result::ZipError),
}

/// 目录里的一个文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InventoryFile {
    /// 文件名（不带目录）。
    pub name: String,
    pub bytes: u64,
}

/// 日志目录里现有的、会放进包里的东西。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Inventory {
    pub logs: Vec<InventoryFile>,
    pub dumps: Vec<InventoryFile>,
}

impl Inventory {
    pub fn log_bytes(&self) -> u64 {
        self.logs.iter().map(|file| file.bytes).sum()
    }

    pub fn dump_bytes(&self) -> u64 {
        self.dumps.iter().map(|file| file.bytes).sum()
    }
}

/// 要附上的文档：磁盘上的那一份，和包里用的文件名。
#[derive(Debug, Clone)]
pub struct BundleDocument {
    pub source: PathBuf,
    /// 放进包里时用的名字（原来的文件名）。
    pub file_name: String,
}

/// 导出要用的材料。
#[derive(Debug)]
pub struct BundleRequest<'a> {
    /// 《系统信息.txt》的内容。
    pub system_info: &'a str,
    /// 日志和转储所在的目录。
    pub log_dir: &'a Path,
    pub document: Option<&'a BundleDocument>,
}

/// 写出来的包的概况。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BundleReport {
    /// zip 文件的字节数。
    pub bytes: u64,
    pub logs: usize,
    pub dumps: usize,
    pub document: bool,
}

/// 保存对话框里的默认文件名：`MagPDF-诊断-<年月日-时分>.zip`。
pub fn default_file_name() -> String {
    chrono::Local::now()
        .format("MagPDF-诊断-%Y%m%d-%H%M.zip")
        .to_string()
}

/// 现在的本地时间，写在《说明.txt》和《系统信息.txt》里：`2026-12-17 10:30`。
pub fn now_text() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M").to_string()
}

/// 看一眼日志目录里有什么：`magpdf-*.log` 是日志，`magpdf-*.dmp` 是崩溃转储。按文件名排，也就是按时间排。
pub fn inventory(log_dir: &Path) -> Inventory {
    Inventory {
        logs: list_files(log_dir, ".log"),
        dumps: list_files(log_dir, ".dmp"),
    }
}

fn list_files(dir: &Path, suffix: &str) -> Vec<InventoryFile> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<InventoryFile> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if !name.starts_with("magpdf-") || !name.ends_with(suffix) {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then_some(InventoryFile {
                name,
                bytes: metadata.len(),
            })
        })
        .collect();
    files.sort_by(|a, b| a.name.cmp(&b.name));
    files
}

/// 《说明.txt》：包里每个东西是什么。
pub fn readme_text(inventory: &Inventory, with_document: bool, generated: &str) -> String {
    let mut text = String::new();
    text.push_str("MagPDF 诊断包\r\n");
    text.push_str(&format!("生成时间：{generated}\r\n\r\n"));
    text.push_str(
        "这个包用来帮助查找程序出错的原因。MagPDF 不联网、不自动上传任何东西，这个包只会在你自己发出去的时候才离开这台电脑。\r\n",
    );
    if with_document {
        text.push_str(
            "这次导出时勾选了“附上当前文档”，所以包里有那份文档的全部内容（见下面的“文档”文件夹）；除此之外，不含你的文档内容和文件名。\r\n",
        );
    } else {
        text.push_str("包里不含你的文档内容和文件名。\r\n");
    }
    text.push_str("\r\n里面的东西：\r\n");
    text.push_str(&format!("  {README_NAME}：就是这份说明。\r\n"));
    text.push_str(&format!(
        "  {SYSTEM_INFO_NAME}：软件版本、Windows 版本、处理器、内存、磁盘剩余空间等，用来对照运行环境。\r\n"
    ));
    text.push_str(&format!(
        "  {LOGS_FOLDER}\\：运行日志，每次启动一个文件，{} 个，共 {}。记着程序做了什么、出过什么错；文件名、路径、用户名、电脑名已经去掉。\r\n",
        inventory.logs.len(),
        human_bytes(inventory.log_bytes())
    ));
    text.push_str(&format!(
        "  {DUMPS_FOLDER}\\：程序崩溃时留下的转储文件，{} 个，共 {}，给开发人员用调试器看（没有崩溃过就是空的）。里面没有文档内容和文件名。\r\n",
        inventory.dumps.len(),
        human_bytes(inventory.dump_bytes())
    ));
    if with_document {
        text.push_str(&format!(
            "  {DOCUMENT_FOLDER}\\：你勾选“附上当前文档”附上的文档，是它在磁盘上最后保存的那一份。\r\n"
        ));
    }
    text
}

/// 写诊断包到 `target`。先写 `<target>.part`，写完才改成 `target`；出错时把 `.part` 删掉，不留半截。
pub fn write_bundle(
    target: &Path,
    request: &BundleRequest<'_>,
    scrubber: &Scrubber,
) -> Result<BundleReport, BundleError> {
    let mut temp = target.as_os_str().to_owned();
    temp.push(".part");
    let temp = PathBuf::from(temp);
    // 上一回失败留下的同名临时文件
    let _ = fs::remove_file(&temp);
    let result = write_into(&temp, request, scrubber);
    let report = match result {
        Ok(report) => report,
        Err(error) => {
            let _ = fs::remove_file(&temp);
            return Err(error);
        }
    };
    if let Err(error) = fs::rename(&temp, target) {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    Ok(report)
}

fn write_into(
    temp: &Path,
    request: &BundleRequest<'_>,
    scrubber: &Scrubber,
) -> Result<BundleReport, BundleError> {
    let file = File::create_new(temp)?;
    let mut zip = ZipWriter::new(BufWriter::new(file));
    let inventory = inventory(request.log_dir);
    let now = chrono::Local::now();
    let stamp = zip_time(&now);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(stamp);

    let generated = now.format("%Y-%m-%d %H:%M").to_string();
    let readme = readme_text(&inventory, request.document.is_some(), &generated);
    add_text(&mut zip, README_NAME, &readme, options, scrubber)?;
    add_text(
        &mut zip,
        SYSTEM_INFO_NAME,
        request.system_info,
        options,
        scrubber,
    )?;

    zip.add_directory(format!("{LOGS_FOLDER}/"), options)?;
    for log in &inventory.logs {
        let path = request.log_dir.join(&log.name);
        // 读不了的（刚好被清理掉了）就跳过，别让整个导出失败
        let Ok(file) = File::open(&path) else {
            continue;
        };
        zip.start_file(format!("{LOGS_FOLDER}/{}", log.name), options)?;
        copy_scrubbed(file, &mut zip, scrubber)?;
    }
    zip.add_directory(format!("{DUMPS_FOLDER}/"), options)?;
    for dump in &inventory.dumps {
        let path = request.log_dir.join(&dump.name);
        let Ok(mut file) = File::open(&path) else {
            continue;
        };
        zip.start_file(format!("{DUMPS_FOLDER}/{}", dump.name), options)?;
        io::copy(&mut file, &mut zip)?;
    }
    let mut document = false;
    if let Some(wanted) = request.document {
        let mut file = File::open(&wanted.source)?;
        let size = file.metadata()?.len();
        zip.start_file(
            format!("{DOCUMENT_FOLDER}/{}", wanted.file_name),
            options.large_file(size >= u64::from(u32::MAX)),
        )?;
        io::copy(&mut file, &mut zip)?;
        document = true;
    }
    let mut writer = zip.finish()?;
    writer.flush()?;
    let file = writer.into_inner().map_err(|error| error.into_error())?;
    file.sync_all()?;
    let bytes = file.metadata()?.len();
    Ok(BundleReport {
        bytes,
        logs: inventory.logs.len(),
        dumps: inventory.dumps.len(),
        document,
    })
}

/// zip 的时间字段（本地时间，只到 2 秒）。时间不在 zip 能表示的范围里就用默认值。
fn zip_time(now: &chrono::DateTime<chrono::Local>) -> DateTime {
    use chrono::{Datelike, Timelike};
    let year = u16::try_from(now.year()).unwrap_or(1980);
    let part = |value: u32| u8::try_from(value).unwrap_or(0);
    DateTime::from_date_and_time(
        year,
        part(now.month()),
        part(now.day()),
        part(now.hour()),
        part(now.minute()),
        part(now.second()),
    )
    .unwrap_or_default()
}

/// 放一个文本文件，内容过一遍 [`Scrubber`]。
fn add_text<W: Write + io::Seek>(
    zip: &mut ZipWriter<W>,
    name: &str,
    text: &str,
    options: SimpleFileOptions,
    scrubber: &Scrubber,
) -> Result<(), BundleError> {
    zip.start_file(name, options)?;
    zip.write_all(scrubber.scrub(text).as_bytes())?;
    Ok(())
}

/// 一行一行读，每一行过一遍 [`Scrubber`] 再写出去。不是 UTF-8 的字节用替换字符顶掉。
fn copy_scrubbed<R: Read, W: Write>(source: R, out: &mut W, scrubber: &Scrubber) -> io::Result<()> {
    let mut reader = BufReader::new(source);
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&line);
        out.write_all(scrubber.scrub(&text).as_bytes())?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "magpdf-diag-bundle-{label}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_logs(dir: &Path) {
        fs::write(
            dir.join("magpdf-20261217-100000-100.log"),
            "2026-12-17 10:00:00.000 INFO  [主进程] 启动\n\
             2026-12-17 10:00:01.000 WARN  [引擎] 读 D:\\客户资料\\合同 甲.pdf 失败\n",
        )
        .unwrap();
        fs::write(
            dir.join("magpdf-20261217-110000-200.log"),
            "2026-12-17 11:00:00.000 INFO  [主进程] 再启动，机器 JACK 用户 admin\n",
        )
        .unwrap();
        fs::write(
            dir.join("magpdf-engine-20261217-100500-300.dmp"),
            b"MDMP\x00\x01\x02",
        )
        .unwrap();
        // 不是我们的文件，不放进包
        fs::write(dir.join("别的东西.txt"), "x").unwrap();
        fs::write(dir.join("magpdf-旧的.log.bak"), "x").unwrap();
    }

    fn open(path: &Path) -> zip::ZipArchive<File> {
        zip::ZipArchive::new(File::open(path).unwrap()).unwrap()
    }

    fn read_entry(archive: &mut zip::ZipArchive<File>, name: &str) -> Vec<u8> {
        let mut bytes = Vec::new();
        archive
            .by_name(name)
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        bytes
    }

    #[test]
    fn the_inventory_lists_logs_and_dumps_in_time_order() {
        let dir = temp_dir("inventory");
        sample_logs(&dir);
        let found = inventory(&dir);
        assert_eq!(
            found
                .logs
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>(),
            [
                "magpdf-20261217-100000-100.log",
                "magpdf-20261217-110000-200.log"
            ]
        );
        assert_eq!(found.dumps.len(), 1);
        assert_eq!(found.dump_bytes(), 7);
        assert!(inventory(&dir.join("没有这个目录")).logs.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_bundle_has_everything_and_scrubs_logs_again() {
        let dir = temp_dir("write");
        sample_logs(&dir);
        let target = dir.join("MagPDF-诊断-20261217-1000.zip");
        let scrubber = Scrubber::with_names(Some("admin"), Some("JACK"));
        scrubber.add_secret("合同 甲");
        let request = BundleRequest {
            system_info: "软件版本：0.1.0\r\n",
            log_dir: &dir,
            document: None,
        };
        let report = write_bundle(&target, &request, &scrubber).unwrap();
        assert_eq!((report.logs, report.dumps, report.document), (2, 1, false));
        assert_eq!(report.bytes, fs::metadata(&target).unwrap().len());
        assert!(!dir.join("MagPDF-诊断-20261217-1000.zip.part").exists());

        let mut archive = open(&target);
        let mut names: Vec<String> = archive
            .file_names()
            .filter_map(Result::ok)
            .map(|name| name.into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            [
                "dumps/",
                "dumps/magpdf-engine-20261217-100500-300.dmp",
                "logs/",
                "logs/magpdf-20261217-100000-100.log",
                "logs/magpdf-20261217-110000-200.log",
                "系统信息.txt",
                "说明.txt",
            ]
        );
        let first = String::from_utf8(read_entry(
            &mut archive,
            "logs/magpdf-20261217-100000-100.log",
        ))
        .unwrap();
        assert!(first.contains("读 <路径>.pdf 失败"), "{first}");
        assert!(
            !first.contains("客户资料") && !first.contains("合同"),
            "{first}"
        );
        let second = String::from_utf8(read_entry(
            &mut archive,
            "logs/magpdf-20261217-110000-200.log",
        ))
        .unwrap();
        assert!(second.contains("机器 <电脑名> 用户 <用户名>"), "{second}");
        assert_eq!(
            read_entry(&mut archive, "dumps/magpdf-engine-20261217-100500-300.dmp"),
            b"MDMP\x00\x01\x02"
        );
        let info = String::from_utf8(read_entry(&mut archive, SYSTEM_INFO_NAME)).unwrap();
        assert_eq!(info, "软件版本：0.1.0\r\n");
        let readme = String::from_utf8(read_entry(&mut archive, README_NAME)).unwrap();
        assert!(readme.contains("不含你的文档内容和文件名"), "{readme}");
        assert!(
            !readme.contains("文档\\"),
            "没勾选时说明里不提文档文件夹：{readme}"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_attached_document_keeps_its_name_and_content() {
        let dir = temp_dir("document");
        sample_logs(&dir);
        let source = dir.join("原件.pdf");
        fs::write(&source, b"%PDF-1.7 hello").unwrap();
        let document = BundleDocument {
            source,
            file_name: "货代 提单 2026.pdf".to_owned(),
        };
        let target = dir.join("包.zip");
        let request = BundleRequest {
            system_info: "x",
            log_dir: &dir,
            document: Some(&document),
        };
        let report = write_bundle(&target, &request, &Scrubber::new()).unwrap();
        assert!(report.document);
        let mut archive = open(&target);
        assert_eq!(
            read_entry(&mut archive, "文档/货代 提单 2026.pdf"),
            b"%PDF-1.7 hello"
        );
        let readme = String::from_utf8(read_entry(&mut archive, README_NAME)).unwrap();
        assert!(readme.contains("附上当前文档"), "{readme}");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// 中文文件名要带上 UTF-8 标志（通用位标志的第 11 位），不然资源管理器按系统代码页读，显示成乱码。
    #[test]
    fn chinese_names_carry_the_utf8_flag() {
        let dir = temp_dir("flag");
        let target = dir.join("包.zip");
        let request = BundleRequest {
            system_info: "x",
            log_dir: &dir,
            document: None,
        };
        write_bundle(&target, &request, &Scrubber::new()).unwrap();
        let bytes = fs::read(&target).unwrap();
        for name in [README_NAME, SYSTEM_INFO_NAME] {
            let needle = name.as_bytes();
            let at = bytes
                .windows(needle.len())
                .position(|window| window == needle)
                .unwrap_or_else(|| panic!("找不到 {name}"));
            // 本地文件头：30 字节固定部分，后面是文件名；标志在偏移 6
            let header = at - 30;
            assert_eq!(&bytes[header..header + 4], b"PK\x03\x04", "{name}");
            let flags = u16::from_le_bytes([bytes[header + 6], bytes[header + 7]]);
            assert_ne!(flags & 0x0800, 0, "{name} 没有 UTF-8 标志：{flags:#06x}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_export_leaves_no_half_written_file() {
        let dir = temp_dir("failure");
        sample_logs(&dir);
        let target = dir.join("包.zip");
        // 要附的文档不存在：写到一半才发现
        let document = BundleDocument {
            source: dir.join("不存在.pdf"),
            file_name: "x.pdf".to_owned(),
        };
        let request = BundleRequest {
            system_info: "x",
            log_dir: &dir,
            document: Some(&document),
        };
        assert!(write_bundle(&target, &request, &Scrubber::new()).is_err());
        assert!(!target.exists());
        assert!(!dir.join("包.zip.part").exists());
        // 目标目录不存在
        let missing = dir.join("没有的目录").join("包.zip");
        let request = BundleRequest {
            system_info: "x",
            log_dir: &dir,
            document: None,
        };
        assert!(write_bundle(&missing, &request, &Scrubber::new()).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_existing_target_is_replaced_and_stale_parts_are_ignored() {
        let dir = temp_dir("replace");
        let target = dir.join("包.zip");
        fs::write(&target, "旧的").unwrap();
        fs::write(dir.join("包.zip.part"), "上次留下的").unwrap();
        let request = BundleRequest {
            system_info: "x",
            log_dir: &dir,
            document: None,
        };
        write_bundle(&target, &request, &Scrubber::new()).unwrap();
        assert!(fs::read(&target).unwrap().starts_with(b"PK"));
        assert!(!dir.join("包.zip.part").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_default_name_has_date_and_time() {
        let name = default_file_name();
        assert!(
            name.starts_with("MagPDF-诊断-") && name.ends_with(".zip"),
            "{name}"
        );
        let middle = name
            .trim_start_matches("MagPDF-诊断-")
            .trim_end_matches(".zip");
        let (date, time) = middle.split_once('-').unwrap();
        assert_eq!((date.len(), time.len()), (8, 4), "{name}");
        assert_eq!(now_text().len(), 16);
    }

    #[test]
    fn the_readme_lists_what_is_inside() {
        let inventory = Inventory {
            logs: vec![InventoryFile {
                name: "a.log".to_owned(),
                bytes: 2048,
            }],
            dumps: Vec::new(),
        };
        let text = readme_text(&inventory, false, "2026-12-17 10:00");
        assert!(text.contains("生成时间：2026-12-17 10:00"));
        assert!(text.contains("logs\\：运行日志，每次启动一个文件，1 个，共 2.0 KB"));
        assert!(text.contains("dumps\\"));
        assert!(text.contains("0 个"));
        let with_document = readme_text(&inventory, true, "x");
        assert!(with_document.contains("文档\\"));
        assert!(with_document.contains("全部内容"));
    }
}
