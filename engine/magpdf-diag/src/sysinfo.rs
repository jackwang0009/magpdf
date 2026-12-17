//! 本机信息（方案 13.4）：诊断包里的《系统信息.txt》用。只读，不改任何东西。
//!
//! 这里只放操作系统层面的事实（Windows 版本、处理器、内存、磁盘剩余空间、DLL 的版本、文件的 SHA-256）；
//! 软件版本、引擎和 PDFium 的版本、WebView2 版本、屏幕缩放这些要从主进程和 Tauri 拿，由主进程拼进同一份文字。
//! 取不到的项返回 `None`，调用的地方写“未知”，不报错：诊断信息不全比导出失败强。

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

/// 一个文件的 SHA-256，十六进制小写。
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    Ok(hex)
}

/// 字节数写成人看的样子：`812 字节`、`1.5 KB`、`23.4 MB`、`1.20 GB`。
pub fn human_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    let value = bytes as f64;
    if bytes < 1024 {
        format!("{bytes} 字节")
    } else if value < MB {
        format!("{:.1} KB", value / KB)
    } else if value < GB {
        format!("{:.1} MB", value / MB)
    } else {
        format!("{:.2} GB", value / GB)
    }
}

/// 逻辑处理器的个数；取不到是 0。
pub fn logical_cores() -> usize {
    std::thread::available_parallelism().map_or(0, std::num::NonZeroUsize::get)
}

/// 内存：（总量，可用）字节数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Memory {
    pub total: u64,
    pub available: u64,
}

/// 一个磁盘（或者目录所在的磁盘）的空间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiskSpace {
    pub free: u64,
    pub total: u64,
}

/// Windows 的名字、版本、内部版本号，例如 `Windows 11 专业版 24H2（内部版本 26100.2314）`。
#[cfg(windows)]
pub fn windows_version() -> Option<String> {
    const KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build = windows_impl::registry_text(KEY, "CurrentBuild")?;
    let build_number: u32 = build.trim().parse().ok()?;
    let revision = windows_impl::registry_number(KEY, "UBR");
    let display = windows_impl::registry_text(KEY, "DisplayVersion")
        .or_else(|| windows_impl::registry_text(KEY, "ReleaseId"));
    // Windows 11 的 `ProductName` 里至今还写着“Windows 10”，按内部版本号（22000 起是 11）改过来
    let name = if build_number >= 22000 {
        "Windows 11"
    } else {
        "Windows 10"
    };
    let edition = windows_impl::registry_text(KEY, "EditionID");
    let mut out = String::from(name);
    if let Some(edition) = edition.filter(|edition| !edition.is_empty()) {
        out.push(' ');
        out.push_str(&edition);
    }
    if let Some(display) = display.filter(|display| !display.is_empty()) {
        out.push(' ');
        out.push_str(&display);
    }
    out.push_str(&match revision {
        Some(revision) => format!("（内部版本 {build_number}.{revision}）"),
        None => format!("（内部版本 {build_number}）"),
    });
    Some(out)
}

/// 处理器型号（注册表里写的）。
#[cfg(windows)]
pub fn cpu_name() -> Option<String> {
    let name = windows_impl::registry_text(
        r"HARDWARE\DESCRIPTION\System\CentralProcessor\0",
        "ProcessorNameString",
    )?;
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty()).then_some(name)
}

/// 物理内存。
#[cfg(windows)]
pub fn memory() -> Option<Memory> {
    windows_impl::memory()
}

/// `path`（一个存在的目录或者盘符根目录）所在磁盘的空间。
#[cfg(windows)]
pub fn disk_space(path: &Path) -> Option<DiskSpace> {
    windows_impl::disk_space(path)
}

/// DLL、可执行文件的版本资源里写的文件版本，例如 `1.31.1`（最后一位是 0 时不写）。
#[cfg(windows)]
pub fn file_version(path: &Path) -> Option<String> {
    windows_impl::file_version(path)
}

#[cfg(not(windows))]
pub fn windows_version() -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn cpu_name() -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn memory() -> Option<Memory> {
    None
}

#[cfg(not(windows))]
pub fn disk_space(_path: &Path) -> Option<DiskSpace> {
    None
}

#[cfg(not(windows))]
pub fn file_version(_path: &Path) -> Option<String> {
    None
}

#[cfg(windows)]
mod windows_impl {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO,
        VerQueryValueW,
    };
    use windows::Win32::System::Registry::{
        HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ, RegGetValueW,
    };
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::core::PCWSTR;

    use super::{DiskSpace, Memory};

    /// 以 0 结尾的 UTF-16。
    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// `HKEY_LOCAL_MACHINE` 下一个字符串值。只读。
    pub fn registry_text(key: &str, value: &str) -> Option<String> {
        let key = wide(key);
        let value = wide(value);
        let mut buffer = vec![0u16; 512];
        let mut bytes = u32::try_from(buffer.len() * 2).ok()?;
        // SAFETY: `key`、`value` 以 0 结尾；`buffer` 有 `bytes` 个字节可写，系统把实际写入的字节数放回 `bytes`。
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                PCWSTR(key.as_ptr()),
                PCWSTR(value.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(buffer.as_mut_ptr().cast::<c_void>()),
                Some(&raw mut bytes),
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let units = (bytes as usize / 2).min(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..units]);
        Some(text.trim_end_matches('\0').trim().to_owned())
    }

    /// `HKEY_LOCAL_MACHINE` 下一个 DWORD 值。
    pub fn registry_number(key: &str, value: &str) -> Option<u32> {
        let key = wide(key);
        let value = wide(value);
        let mut number = 0u32;
        let mut bytes = 4u32;
        // SAFETY: `key`、`value` 以 0 结尾；`number` 有 4 个字节可写。
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                PCWSTR(key.as_ptr()),
                PCWSTR(value.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some((&raw mut number).cast::<c_void>()),
                Some(&raw mut bytes),
            )
        };
        (status == ERROR_SUCCESS).then_some(number)
    }

    pub fn memory() -> Option<Memory> {
        let mut status = MEMORYSTATUSEX {
            dwLength: u32::try_from(size_of::<MEMORYSTATUSEX>()).ok()?,
            ..Default::default()
        };
        // SAFETY: `status` 是初始化过的、`dwLength` 填好的结构。
        unsafe { GlobalMemoryStatusEx(&raw mut status) }.ok()?;
        Some(Memory {
            total: status.ullTotalPhys,
            available: status.ullAvailPhys,
        })
    }

    pub fn disk_space(path: &Path) -> Option<DiskSpace> {
        let mut wide_path: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide_path.push(0);
        let mut free = 0u64;
        let mut total = 0u64;
        // SAFETY: `wide_path` 以 0 结尾；两个输出都指向本函数里的局部变量。
        unsafe {
            GetDiskFreeSpaceExW(
                PCWSTR(wide_path.as_ptr()),
                Some(&raw mut free),
                Some(&raw mut total),
                None,
            )
        }
        .ok()?;
        Some(DiskSpace { free, total })
    }

    pub fn file_version(path: &Path) -> Option<String> {
        let mut wide_path: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide_path.push(0);
        let file = PCWSTR(wide_path.as_ptr());
        // SAFETY: `file` 以 0 结尾，在整个函数里有效。
        let size = unsafe { GetFileVersionInfoSizeW(file, None) };
        if size == 0 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        // SAFETY: `block` 有 `size` 个字节可写。
        unsafe { GetFileVersionInfoW(file, None, size, block.as_mut_ptr().cast::<c_void>()) }
            .ok()?;
        let root = wide("\\");
        let mut info: *mut c_void = std::ptr::null_mut();
        let mut length = 0u32;
        // SAFETY: `block` 是上面取到的版本资源，`root` 以 0 结尾；成功时 `info` 指向 `block` 内部的
        // `VS_FIXEDFILEINFO`（只在 `block` 活着的时候用）。
        let found = unsafe {
            VerQueryValueW(
                block.as_ptr().cast::<c_void>(),
                PCWSTR(root.as_ptr()),
                &raw mut info,
                &raw mut length,
            )
        };
        let wanted = u32::try_from(size_of::<VS_FIXEDFILEINFO>()).ok()?;
        if !found.as_bool() || info.is_null() || length < wanted {
            return None;
        }
        // SAFETY: 上面核对过 `info` 非空、至少有一个 `VS_FIXEDFILEINFO` 那么长，指向 `block` 里；
        // `read_unaligned` 因为版本资源里的位置不保证对齐。
        let fixed = unsafe { info.cast::<VS_FIXEDFILEINFO>().read_unaligned() };
        let (major, minor) = (fixed.dwFileVersionMS >> 16, fixed.dwFileVersionMS & 0xffff);
        let (build, revision) = (fixed.dwFileVersionLS >> 16, fixed.dwFileVersionLS & 0xffff);
        Some(if revision == 0 {
            format!("{major}.{minor}.{build}")
        } else {
            format!("{major}.{minor}.{build}.{revision}")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_readable() {
        assert_eq!(human_bytes(0), "0 字节");
        assert_eq!(human_bytes(812), "812 字节");
        assert_eq!(human_bytes(1536), "1.5 KB");
        assert_eq!(human_bytes(5 * 1024 * 1024), "5.0 MB");
        assert_eq!(human_bytes(3 * 1024 * 1024 * 1024), "3.00 GB");
    }

    #[test]
    fn sha256_matches_the_known_value() {
        let dir = std::env::temp_dir().join(format!("magpdf-diag-sha-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("abc.txt");
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(
            sha256_file(&file).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(sha256_file(&dir.join("没有.txt")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn this_machine_answers() {
        let windows = windows_version().unwrap();
        assert!(windows.starts_with("Windows 1"), "{windows}");
        assert!(windows.contains("内部版本"), "{windows}");
        assert!(!cpu_name().unwrap().is_empty());
        assert!(logical_cores() >= 1);
        let memory = memory().unwrap();
        assert!(memory.total > 0 && memory.available <= memory.total);
        let disk = disk_space(&std::env::temp_dir()).unwrap();
        assert!(disk.total > 0 && disk.free <= disk.total);
        assert!(disk_space(Path::new(r"Z:\这个盘不会有\吧")).is_none());
    }

    /// 系统自带的 DLL 都有版本资源。
    #[cfg(windows)]
    #[test]
    fn file_versions_are_read() {
        let system = std::env::var_os("SystemRoot").unwrap();
        let kernel = Path::new(&system).join("System32").join("kernel32.dll");
        let version = file_version(&kernel).unwrap();
        assert!(version.split('.').count() >= 3, "{version}");
        assert!(
            version.split('.').all(|part| part.parse::<u32>().is_ok()),
            "{version}"
        );
        assert!(file_version(Path::new(r"Z:\没有.dll")).is_none());
    }
}
