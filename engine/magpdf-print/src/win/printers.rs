//! 打印机列表（`EnumPrintersW`）和默认打印机（`GetDefaultPrinterW`）。

use magpdf_ipc::messages::PrinterInfo;
use windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
use windows::Win32::Graphics::Printing::{
    EnumPrintersW, GetDefaultPrinterW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL,
    PRINTER_INFO_2W,
};
use windows::core::{HRESULT, PCWSTR, PWSTR};

use super::os::code_of;
use super::wide::{from_pwstr, from_wide};
use crate::error::PrintError;
use crate::status::{port_prints_to_file, status_from_flags};

/// 一块按 8 字节对齐的缓冲区：`EnumPrintersW` 把含指针的结构体写在开头，要按指针的对齐放。
struct AlignedBytes {
    words: Vec<u64>,
    len: usize,
}

impl AlignedBytes {
    fn new(len: usize) -> Self {
        Self {
            words: vec![0; len.div_ceil(8)],
            len,
        }
    }

    fn as_mut_slice(&mut self) -> &mut [u8] {
        // SAFETY: words 是 len.div_ceil(8) 个已初始化的 u64，共 8 * words.len() >= len 字节；u8 没有对齐
        // 要求，也没有无效的取值。借用期间 self 被独占借用。
        unsafe { std::slice::from_raw_parts_mut(self.words.as_mut_ptr().cast::<u8>(), self.len) }
    }

    fn as_ptr(&self) -> *const u8 {
        self.words.as_ptr().cast::<u8>()
    }
}

/// 缓冲区不够时按系统报的大小重来，最多几次（两次调用之间可能装上或删掉了打印机）。
const MAX_ATTEMPTS: usize = 3;

/// 系统里的打印机，默认打印机排在最前，其余保持系统给的顺序。
pub fn list_printers() -> Result<Vec<PrinterInfo>, PrintError> {
    let default = default_printer_name();
    let mut printers = enumerate()?;
    if let Some(default) = &default
        && let Some(index) = printers
            .iter()
            .position(|p| p.name.eq_ignore_ascii_case(default) || p.name == *default)
    {
        let first = printers.remove(index);
        printers.insert(
            0,
            PrinterInfo {
                is_default: true,
                ..first
            },
        );
    }
    Ok(printers)
}

/// 按名字找一台打印机。Windows 的打印机名不分大小写。
pub fn printer_info(name: &str) -> Result<PrinterInfo, PrintError> {
    let printers = list_printers()?;
    printers
        .iter()
        .find(|p| p.name == name)
        .or_else(|| {
            printers
                .iter()
                .find(|p| p.name.to_lowercase() == name.to_lowercase())
        })
        .cloned()
        .ok_or_else(|| PrintError::PrinterNotFound(name.to_owned()))
}

/// 默认打印机的名字；没有默认打印机时是 `None`。
pub fn default_printer_name() -> Option<String> {
    let mut chars = 0u32;
    // SAFETY: 不给缓冲区，只查需要多少个字符（含结尾的 NUL）；chars 指向栈上的变量。这次调用按约定会失败
    // （缓冲区不够），返回值没有用。
    let _ = unsafe { GetDefaultPrinterW(None, &mut chars) };
    if chars == 0 {
        return None;
    }
    let mut buffer = vec![0u16; usize::try_from(chars).ok()?];
    // SAFETY: buffer 有 chars 个 u16 可写，chars 如实告诉了系统。
    let ok = unsafe { GetDefaultPrinterW(Some(PWSTR(buffer.as_mut_ptr())), &mut chars) };
    if !ok.as_bool() {
        return None;
    }
    let name = from_wide(&buffer);
    (!name.is_empty()).then_some(name)
}

fn enumerate() -> Result<Vec<PrinterInfo>, PrintError> {
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
    let mut capacity = 0usize;
    for _ in 0..MAX_ATTEMPTS {
        let mut buffer = AlignedBytes::new(capacity);
        let mut needed = 0u32;
        let mut returned = 0u32;
        let target = (capacity > 0).then(|| buffer.as_mut_slice());
        // SAFETY: target 是 None，或者是 capacity 字节的可写缓冲区，容量如实传给系统；needed 和 returned
        // 指向栈上的变量。
        let result =
            unsafe { EnumPrintersW(flags, PCWSTR::null(), 2, target, &mut needed, &mut returned) };
        match result {
            Ok(()) => return parse(&buffer, returned),
            Err(error) if error.code() == HRESULT::from_win32(ERROR_INSUFFICIENT_BUFFER.0) => {
                capacity = usize::try_from(needed)
                    .map_err(|_| PrintError::from_os("读取打印机列表", 0))?;
            }
            Err(error) => return Err(PrintError::from_os("读取打印机列表", code_of(&error))),
        }
    }
    Err(PrintError::Other(
        "打印机列表一直在变化，没能读取，请稍后再试".to_owned(),
    ))
}

fn parse(buffer: &AlignedBytes, returned: u32) -> Result<Vec<PrinterInfo>, PrintError> {
    let count = usize::try_from(returned).unwrap_or(0);
    if count == 0 {
        return Ok(Vec::new());
    }
    if count.saturating_mul(size_of::<PRINTER_INFO_2W>()) > buffer.len {
        return Err(PrintError::Other(
            "系统返回的打印机列表不完整，请稍后再试".to_owned(),
        ));
    }
    // SAFETY: EnumPrintersW 成功后，缓冲区开头是 returned 个 PRINTER_INFO_2W（上面核对了放得下），
    // 缓冲区按 8 字节对齐，满足结构体的对齐；结构体里的字符串指针都指向同一块缓冲区，缓冲区在本函数
    // 返回前一直有效、不会被改动。
    let infos =
        unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<PRINTER_INFO_2W>(), count) };
    let mut printers: Vec<PrinterInfo> = Vec::with_capacity(count);
    for info in infos {
        // SAFETY: 同上，字符串指针是空指针或者指向缓冲区里以 NUL 结尾的字符串。
        let (name, driver, ports) = unsafe {
            (
                from_pwstr(info.pPrinterName),
                from_pwstr(info.pDriverName),
                from_pwstr(info.pPortName),
            )
        };
        if name.is_empty() || printers.iter().any(|p| p.name.eq_ignore_ascii_case(&name)) {
            continue;
        }
        printers.push(PrinterInfo {
            name,
            driver,
            is_default: false,
            status: status_from_flags(info.Status, info.Attributes),
            to_file: port_prints_to_file(&ports),
        });
    }
    Ok(printers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listing_printers_puts_the_default_first() {
        // 机器上有没有打印机、有几台不一定，只核对结构：默认打印机在最前，名字不重复，别的都不是默认。
        let printers = list_printers().unwrap();
        let default = default_printer_name();
        if let Some(default) = default {
            let first = printers.first().expect("有默认打印机时列表不会是空的");
            assert!(first.is_default);
            assert_eq!(first.name.to_lowercase(), default.to_lowercase());
        }
        assert!(printers.iter().skip(1).all(|p| !p.is_default));
        let mut names: Vec<String> = printers.iter().map(|p| p.name.to_lowercase()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), printers.len());
    }

    #[test]
    fn unknown_printer_is_reported_as_not_found() {
        let error = printer_info("不存在的打印机 MagPDF 测试").unwrap_err();
        assert!(matches!(error, PrintError::PrinterNotFound(_)), "{error:?}");
    }

    #[test]
    fn print_to_pdf_prints_to_a_file_when_installed() {
        let Ok(printer) = printer_info("Microsoft Print to PDF") else {
            eprintln!("没有 Microsoft Print to PDF，跳过");
            return;
        };
        assert!(printer.to_file);
        assert!(!printer.driver.is_empty());
    }
}
