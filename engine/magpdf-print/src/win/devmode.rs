//! 驱动设置（`DEVMODEW`）：取驱动的默认值、校验界面交回来的、改纸张份数双面彩色、和驱动打交道的底层调用。
//!
//! `DEVMODE` 由两段组成：前面是公开的字段（`dmSize` 字节），后面紧跟驱动自己的私有数据（`dmDriverExtra`
//! 字节），整体不透明，原样存取。这里用字节数组存，字段按偏移读写，不把字节强转成结构体：字节数组没有
//! 对齐要求，也不会因为长度不够而越界；只有交给 Win32 的那一刻才复制到按 4 字节对齐的缓冲区里。
//!
//! 界面交回来的 Base64 不可信（[`DevMode::from_untrusted`]）：先查长度和头部，再确认是这台打印机的驱动生成
//! 的，最后让驱动用 `DocumentPropertiesW` 校验一遍；用的永远是驱动写出来的那份，界面的字节不会直接交给
//! `CreateDC`。

use std::fmt;
use std::mem::{offset_of, size_of};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use magpdf_ipc::messages::{PrintColor, PrintDuplex, PrintSettings};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    DEVMODE_FIELD_FLAGS, DEVMODEW, DEVMODEW_0_0, DM_COLLATE, DM_COLOR, DM_COPIES, DM_DUPLEX,
    DM_FORMNAME, DM_IN_BUFFER, DM_OUT_BUFFER, DM_PAPERLENGTH, DM_PAPERSIZE, DM_PAPERWIDTH,
};
use windows::Win32::Graphics::Printing::{
    ClosePrinter, DocumentPropertiesW, OpenPrinterW, PRINTER_HANDLE,
};
use windows::core::PCWSTR;

use super::os::{code_of, last_error};
use super::wide::{from_wide, to_wide};
use crate::error::PrintError;

// 字段在 `DEVMODEW` 里的位置，直接取自 `windows` crate 的结构体定义。
const OFF_DEVICE_NAME: usize = offset_of!(DEVMODEW, dmDeviceName);
const OFF_SIZE: usize = offset_of!(DEVMODEW, dmSize);
const OFF_DRIVER_EXTRA: usize = offset_of!(DEVMODEW, dmDriverExtra);
const OFF_FIELDS: usize = offset_of!(DEVMODEW, dmFields);
const OFF_BLOCK: usize = offset_of!(DEVMODEW, Anonymous1);
const OFF_PAPER_SIZE: usize = OFF_BLOCK + offset_of!(DEVMODEW_0_0, dmPaperSize);
const OFF_COPIES: usize = OFF_BLOCK + offset_of!(DEVMODEW_0_0, dmCopies);
const OFF_COLOR: usize = offset_of!(DEVMODEW, dmColor);
const OFF_DUPLEX: usize = offset_of!(DEVMODEW, dmDuplex);
const OFF_COLLATE: usize = offset_of!(DEVMODEW, dmCollate);
const OFF_FORM_NAME: usize = offset_of!(DEVMODEW, dmFormName);

/// `dmDeviceName`、`dmFormName` 都是 32 个 UTF-16 字符。
const NAME_CHARS: usize = 32;

/// 公开部分至少要覆盖到 `dmFormName` 结束：这是 Windows 2000 以后所有打印驱动都有的部分，下面读写的字段都在里面。
const MIN_PUBLIC_SIZE: usize = OFF_FORM_NAME + NAME_CHARS * size_of::<u16>();

/// 公开部分的上限。当前的 `DEVMODEW` 是 220 字节，留够以后加字段的余地，再大就不是正常的驱动设置。
const MAX_PUBLIC_SIZE: usize = 1024;

/// Base64 文本的长度上限：公开部分和私有部分各自最大 `u16` 能表示的长度，编成 Base64 不到 90000 个字符。
const MAX_BASE64_CHARS: usize = 100_000;

/// `DocumentPropertiesW` 的返回值：用户点了“确定”、点了“取消”。
const IDOK: i32 = 1;
const IDCANCEL: i32 = 2;

/// 打印机驱动的设置。
#[derive(Clone, PartialEq, Eq)]
pub struct DevMode {
    /// `dmSize + dmDriverExtra` 个字节，不多不少。
    bytes: Vec<u8>,
}

impl fmt::Debug for DevMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DevMode")
            .field("device", &self.device_name())
            .field("len", &self.bytes.len())
            .finish()
    }
}

/// 对驱动设置要改的几项。`None` 的不动。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DevModeEdit {
    pub paper_id: Option<i32>,
    pub copies: Option<u32>,
    pub collate: Option<bool>,
    pub duplex: Option<PrintDuplex>,
    pub color: Option<PrintColor>,
}

impl DevModeEdit {
    /// 打印设置里和驱动有关的几项：纸张、双面、彩色。份数和逐份由调用方决定交给驱动还是自己重复，这里不带。
    pub fn from_settings(settings: &PrintSettings) -> Self {
        Self {
            paper_id: settings.paper_id,
            duplex: Some(settings.duplex),
            color: Some(settings.color),
            ..Self::default()
        }
    }
}

impl DevMode {
    /// 驱动的默认设置。
    pub fn default_for(printer: &str) -> Result<Self, PrintError> {
        driver_call(printer, None, 0, None).map(|(_, devmode)| devmode)
    }

    /// 校验界面交回来的驱动设置（Base64）。格式不对、不是这台打印机的、驱动不认，都返回错误。
    pub fn from_untrusted(printer: &str, text: &str) -> Result<Self, PrintError> {
        if text.len() > MAX_BASE64_CHARS {
            return Err(bad("驱动设置的长度不对，请重新选择打印机"));
        }
        let bytes = STANDARD
            .decode(text.trim())
            .map_err(|_| bad("驱动设置的格式不对，请重新选择打印机"))?;
        let candidate = Self::from_checked_bytes(&bytes)?;
        // 不是这台打印机的驱动生成的设置：驱动私有数据的格式对不上，不能交给驱动去解析。
        let reference = Self::default_for(printer)?;
        if candidate.device_name() != reference.device_name() {
            return Err(bad("这份驱动设置不是这台打印机的，请重新选择打印机"));
        }
        let (_, validated) = driver_call(printer, Some(&candidate), 0, None)?;
        Ok(validated)
    }

    /// Base64，原样放进 `PrintSettings::devmode`。
    pub fn to_base64(&self) -> String {
        STANDARD.encode(&self.bytes)
    }

    /// 按字节检查头部：够长、`dmSize` 合理、`dmSize + dmDriverExtra` 不超过数据长度。数据后面多出来的
    /// 字节丢掉。检查过的字节才能放进 [`DevMode`]。
    fn from_checked_bytes(bytes: &[u8]) -> Result<Self, PrintError> {
        if bytes.len() < MIN_PUBLIC_SIZE {
            return Err(bad("驱动设置的长度不对，请重新选择打印机"));
        }
        let public = usize::from(read_u16(bytes, OFF_SIZE));
        let private = usize::from(read_u16(bytes, OFF_DRIVER_EXTRA));
        if !(MIN_PUBLIC_SIZE..=MAX_PUBLIC_SIZE).contains(&public) || public + private > bytes.len()
        {
            return Err(bad("驱动设置的长度不对，请重新选择打印机"));
        }
        Ok(Self {
            bytes: bytes[..public + private].to_vec(),
        })
    }

    /// 驱动设置对应的设备名（打印机名，驱动写的，最多 31 个字符）。
    pub fn device_name(&self) -> String {
        self.wide_name(OFF_DEVICE_NAME)
    }

    /// 现在选的纸张的表单名。
    pub fn form_name(&self) -> String {
        self.wide_name(OFF_FORM_NAME)
    }

    fn wide_name(&self, offset: usize) -> String {
        let chars: Vec<u16> = (0..NAME_CHARS)
            .map(|i| read_u16(&self.bytes, offset + i * 2))
            .collect();
        from_wide(&chars)
    }

    fn has(&self, flag: DEVMODE_FIELD_FLAGS) -> bool {
        read_u32(&self.bytes, OFF_FIELDS) & flag.0 != 0
    }

    fn set_flags(&mut self, set: &[DEVMODE_FIELD_FLAGS], clear: &[DEVMODE_FIELD_FLAGS]) {
        let mut fields = read_u32(&self.bytes, OFF_FIELDS);
        for flag in set {
            fields |= flag.0;
        }
        for flag in clear {
            fields &= !flag.0;
        }
        write_u32(&mut self.bytes, OFF_FIELDS, fields);
    }

    /// 现在选的纸张编号（`dmPaperSize`）；驱动设置里没有选标准纸张时是 `None`。
    pub fn paper_id(&self) -> Option<i32> {
        if !self.has(DM_PAPERSIZE) {
            return None;
        }
        let id = read_u16(&self.bytes, OFF_PAPER_SIZE).cast_signed();
        (id > 0).then_some(i32::from(id))
    }

    /// 驱动设置里的份数，没写就是 1 份。
    pub fn copies(&self) -> u32 {
        if !self.has(DM_COPIES) {
            return 1;
        }
        u32::from(read_u16(&self.bytes, OFF_COPIES).max(1))
    }

    /// 驱动设置里是不是逐份。
    pub fn collate(&self) -> bool {
        self.has(DM_COLLATE) && read_u16(&self.bytes, OFF_COLLATE) == 1
    }

    pub fn duplex(&self) -> PrintDuplex {
        if !self.has(DM_DUPLEX) {
            return PrintDuplex::None;
        }
        match read_u16(&self.bytes, OFF_DUPLEX) {
            2 => PrintDuplex::Long,
            3 => PrintDuplex::Short,
            _ => PrintDuplex::None,
        }
    }

    /// 驱动设置里是彩色还是黑白（驱动设置里没写时按彩色）。
    pub fn color(&self) -> PrintColor {
        if self.has(DM_COLOR) && read_u16(&self.bytes, OFF_COLOR) == 1 {
            PrintColor::Gray
        } else {
            PrintColor::Color
        }
    }

    /// 改纸张、份数、逐份、双面、彩色，然后让驱动校验。纸张和双面驱动不认的时候报错（打出来和用户选的不一样，
    /// 比出错更糟）；彩色、份数、逐份驱动不支持的话，驱动自己会改回它能做的，由调用方读回来再决定。
    pub fn apply(&mut self, printer: &str, edit: &DevModeEdit) -> Result<(), PrintError> {
        let mut candidate = self.clone();
        candidate.write(edit)?;
        let (_, validated) = driver_call(printer, Some(&candidate), 0, None)?;
        if let Some(id) = edit.paper_id
            && validated.paper_id() != Some(id)
        {
            return Err(bad("这台打印机不支持所选的纸张，请重新选择纸张"));
        }
        if let Some(duplex) = edit.duplex
            && duplex != PrintDuplex::None
            && validated.duplex() != duplex
        {
            return Err(bad("这台打印机不支持双面打印，请改成单面"));
        }
        *self = validated;
        Ok(())
    }

    fn write(&mut self, edit: &DevModeEdit) -> Result<(), PrintError> {
        if let Some(id) = edit.paper_id {
            let id = i16::try_from(id).ok().filter(|&id| id > 0);
            let id = id.ok_or_else(|| bad("纸张编号不合法，请重新选择纸张"))?;
            write_u16(&mut self.bytes, OFF_PAPER_SIZE, id.cast_unsigned());
            // 按编号选纸：自定义的长宽和表单名要让开，不然驱动会优先认它们
            self.set_flags(
                &[DM_PAPERSIZE],
                &[DM_PAPERLENGTH, DM_PAPERWIDTH, DM_FORMNAME],
            );
        }
        if let Some(copies) = edit.copies {
            let copies = i16::try_from(copies.clamp(1, 999)).unwrap_or(1);
            write_u16(&mut self.bytes, OFF_COPIES, copies.cast_unsigned());
            self.set_flags(&[DM_COPIES], &[]);
        }
        if let Some(collate) = edit.collate {
            write_u16(&mut self.bytes, OFF_COLLATE, u16::from(collate));
            self.set_flags(&[DM_COLLATE], &[]);
        }
        if let Some(duplex) = edit.duplex {
            let value: u16 = match duplex {
                PrintDuplex::None => 1,
                PrintDuplex::Long => 2,
                PrintDuplex::Short => 3,
            };
            write_u16(&mut self.bytes, OFF_DUPLEX, value);
            self.set_flags(&[DM_DUPLEX], &[]);
        }
        if let Some(color) = edit.color {
            let value: u16 = match color {
                PrintColor::Gray => 1,
                PrintColor::Color => 2,
            };
            write_u16(&mut self.bytes, OFF_COLOR, value);
            self.set_flags(&[DM_COLOR], &[]);
        }
        Ok(())
    }

    /// 交给 `CreateDCW` / `CreateICW` 的指针要按 4 字节对齐，这里复制一份对齐的。
    pub(super) fn to_aligned(&self) -> AlignedDevMode {
        AlignedDevMode::from_bytes(&self.bytes)
    }
}

fn bad(message: &str) -> PrintError {
    PrintError::DevMode(message.to_owned())
}

fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    bytes
        .get(offset..offset + 2)
        .map_or(0, |b| u16::from_le_bytes([b[0], b[1]]))
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    bytes
        .get(offset..offset + 4)
        .map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn write_u16(bytes: &mut [u8], offset: usize, value: u16) {
    if let Some(target) = bytes.get_mut(offset..offset + 2) {
        target.copy_from_slice(&value.to_le_bytes());
    }
}

fn write_u32(bytes: &mut [u8], offset: usize, value: u32) {
    if let Some(target) = bytes.get_mut(offset..offset + 4) {
        target.copy_from_slice(&value.to_le_bytes());
    }
}

/// 按 4 字节对齐的一份驱动设置，交给 Win32 用。
pub(super) struct AlignedDevMode {
    words: Vec<u32>,
    len: usize,
}

impl AlignedDevMode {
    fn from_bytes(bytes: &[u8]) -> Self {
        let mut aligned = Self::zeroed(bytes.len());
        aligned.bytes_mut().copy_from_slice(bytes);
        aligned
    }

    fn zeroed(len: usize) -> Self {
        Self {
            words: vec![0; len.div_ceil(4)],
            len,
        }
    }

    fn bytes(&self) -> &[u8] {
        // SAFETY: words 有 len.div_ceil(4) 个已初始化的 u32，共至少 len 个字节；u8 没有对齐要求，
        // 任何字节都是有效的 u8。
        unsafe { std::slice::from_raw_parts(self.words.as_ptr().cast::<u8>(), self.len) }
    }

    fn bytes_mut(&mut self) -> &mut [u8] {
        // SAFETY: 同 `bytes`；&mut self 保证独占。
        unsafe { std::slice::from_raw_parts_mut(self.words.as_mut_ptr().cast::<u8>(), self.len) }
    }

    pub(super) fn as_ptr(&self) -> *const DEVMODEW {
        self.words.as_ptr().cast::<DEVMODEW>()
    }

    fn as_mut_ptr(&mut self) -> *mut DEVMODEW {
        self.words.as_mut_ptr().cast::<DEVMODEW>()
    }
}

/// 一个打开的打印机句柄，析构时关闭。
struct PrinterHandle(PRINTER_HANDLE);

impl PrinterHandle {
    fn open(printer: &str) -> Result<Self, PrintError> {
        /// `ERROR_INVALID_PRINTER_NAME`
        const INVALID_PRINTER_NAME: u32 = 1801;
        /// `ERROR_FILE_NOT_FOUND`：有的 Windows 版本对不存在的打印机报这个。
        const FILE_NOT_FOUND: u32 = 2;
        let name = to_wide(printer);
        let mut handle = PRINTER_HANDLE::default();
        // SAFETY: name 以 NUL 结尾，在调用期间有效；handle 指向栈上可写的变量；不要默认设置（None）。
        let result = unsafe { OpenPrinterW(PCWSTR(name.as_ptr()), &mut handle, None) };
        match result {
            Ok(()) => Ok(Self(handle)),
            Err(error) => match code_of(&error) {
                INVALID_PRINTER_NAME | FILE_NOT_FOUND => {
                    Err(PrintError::PrinterNotFound(printer.to_owned()))
                }
                code => Err(PrintError::from_os("连接打印机", code)),
            },
        }
    }
}

impl Drop for PrinterHandle {
    fn drop(&mut self) {
        // SAFETY: 句柄是 open 里 OpenPrinterW 成功返回的，只在这里关闭一次。
        let _ = unsafe { ClosePrinter(self.0) };
    }
}

/// 用户在“属性”对话框里点了什么。
pub(super) enum Outcome {
    Confirmed,
    Cancelled,
}

/// 和驱动交换一份设置（`DocumentPropertiesW`）：先问驱动需要多大的缓冲区，再把 `input`（有的话）交给驱动，
/// 让它校验，写出一份它认可的设置。`extra_mode` 可以加 `DM_IN_PROMPT` 弹属性对话框（`parent` 是父窗口）。
pub(super) fn driver_call(
    printer: &str,
    input: Option<&DevMode>,
    extra_mode: u32,
    parent: Option<HWND>,
) -> Result<(Outcome, DevMode), PrintError> {
    let handle = PrinterHandle::open(printer)?;
    let name = to_wide(printer);
    // SAFETY: 两个设置指针都是 None、fMode 为 0：只查需要的缓冲区大小，不读写任何设置。name 以 NUL 结尾。
    let needed =
        unsafe { DocumentPropertiesW(None, handle.0, PCWSTR(name.as_ptr()), None, None, 0) };
    let size = usize::try_from(needed)
        .ok()
        .filter(|&size| size >= MIN_PUBLIC_SIZE)
        .ok_or_else(|| bad("读不到这台打印机的驱动设置，请检查打印机是否可用"))?;

    let mut output = AlignedDevMode::zeroed(size);
    let aligned_input = input.map(DevMode::to_aligned);
    let mut mode = DM_OUT_BUFFER.0 | extra_mode;
    if input.is_some() {
        mode |= DM_IN_BUFFER.0;
    }
    // SAFETY: output 是 size 字节、4 字节对齐的可写缓冲区，大小正是上面问出来的；输入（有的话）是
    // 4 字节对齐、长度等于 dmSize + dmDriverExtra 的一份校验过头部的设置；name 以 NUL 结尾；
    // 两块缓冲区在调用期间都不会被移动或释放。
    let result = unsafe {
        DocumentPropertiesW(
            parent,
            handle.0,
            PCWSTR(name.as_ptr()),
            Some(output.as_mut_ptr()),
            aligned_input.as_ref().map(AlignedDevMode::as_ptr),
            mode,
        )
    };
    let outcome = match result {
        IDOK => Outcome::Confirmed,
        IDCANCEL => Outcome::Cancelled,
        _ => return Err(PrintError::from_os("向驱动取打印设置", last_error())),
    };
    // 驱动写出来的也要查头部，再按头部里写的长度截下来
    Ok((outcome, DevMode::from_checked_bytes(output.bytes())?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一份头部合法的假设置：`public` 字节公开部分加 `private` 字节私有部分。
    fn fake(public: u16, private: u16, device: &str) -> Vec<u8> {
        let mut bytes = vec![0u8; usize::from(public) + usize::from(private)];
        write_u16(&mut bytes, OFF_SIZE, public);
        write_u16(&mut bytes, OFF_DRIVER_EXTRA, private);
        for (i, unit) in device.encode_utf16().take(NAME_CHARS - 1).enumerate() {
            write_u16(&mut bytes, OFF_DEVICE_NAME + i * 2, unit);
        }
        bytes
    }

    #[test]
    fn field_offsets_match_the_windows_layout() {
        assert_eq!(OFF_DEVICE_NAME, 0);
        assert_eq!(OFF_SIZE, 68);
        assert_eq!(OFF_DRIVER_EXTRA, 70);
        assert_eq!(OFF_FIELDS, 72);
        assert_eq!(OFF_PAPER_SIZE, 78);
        assert_eq!(OFF_COPIES, 86);
        assert_eq!(OFF_COLOR, 92);
        assert_eq!(OFF_DUPLEX, 94);
        assert_eq!(OFF_COLLATE, 100);
        assert_eq!(OFF_FORM_NAME, 102);
        assert_eq!(MIN_PUBLIC_SIZE, 166);
        assert_eq!(size_of::<DEVMODEW>(), 220);
    }

    #[test]
    fn well_formed_header_is_accepted_and_trailing_bytes_are_dropped() {
        let mut bytes = fake(220, 30, "标签机");
        bytes.extend_from_slice(&[9; 50]);
        let devmode = DevMode::from_checked_bytes(&bytes).unwrap();
        assert_eq!(devmode.bytes.len(), 250);
        assert_eq!(devmode.device_name(), "标签机");
    }

    #[test]
    fn short_data_is_rejected() {
        assert!(DevMode::from_checked_bytes(&[]).is_err());
        assert!(DevMode::from_checked_bytes(&[0; 100]).is_err());
        assert!(DevMode::from_checked_bytes(&fake(220, 0, "x")[..165]).is_err());
    }

    #[test]
    fn declared_length_longer_than_the_data_is_rejected() {
        let bytes = fake(220, 100, "x");
        assert!(DevMode::from_checked_bytes(&bytes[..300]).is_err());
        // 公开部分自己就超过了数据
        let mut bytes = fake(220, 0, "x");
        write_u16(&mut bytes, OFF_SIZE, 400);
        assert!(DevMode::from_checked_bytes(&bytes).is_err());
    }

    #[test]
    fn unreasonable_public_size_is_rejected() {
        // 公开部分比必须有的字段还短
        let mut bytes = fake(220, 0, "x");
        write_u16(&mut bytes, OFF_SIZE, 100);
        assert!(DevMode::from_checked_bytes(&bytes).is_err());
        // 公开部分大得离谱
        let bytes = fake(5000, 0, "x");
        assert!(DevMode::from_checked_bytes(&bytes).is_err());
    }

    #[test]
    fn garbage_bytes_are_rejected() {
        // 乱填的字节：头部里的长度字段是乱的
        assert!(DevMode::from_checked_bytes(&[0xFF; 400]).is_err());
        assert!(DevMode::from_checked_bytes(&[0x41; 400]).is_err());
        assert!(DevMode::from_checked_bytes(&[0; 400]).is_err());
        // 以下都在碰到打印机之前就被拒绝
        assert!(DevMode::from_untrusted("任意", "!!!不是 Base64!!!").is_err());
        assert!(DevMode::from_untrusted("任意", "").is_err());
        assert!(DevMode::from_untrusted("任意", &"A".repeat(MAX_BASE64_CHARS + 1)).is_err());
        assert!(DevMode::from_untrusted("任意", &STANDARD.encode([1u8, 2, 3])).is_err());
        assert!(DevMode::from_untrusted("任意", &STANDARD.encode([0xFFu8; 400])).is_err());
    }

    #[test]
    fn fields_are_written_and_read_back() {
        let mut devmode = DevMode::from_checked_bytes(&fake(220, 4, "x")).unwrap();
        devmode
            .write(&DevModeEdit {
                paper_id: Some(9),
                copies: Some(3),
                collate: Some(true),
                duplex: Some(PrintDuplex::Short),
                color: Some(PrintColor::Gray),
            })
            .unwrap();
        assert_eq!(devmode.paper_id(), Some(9));
        assert_eq!(devmode.copies(), 3);
        assert!(devmode.collate());
        assert_eq!(devmode.duplex(), PrintDuplex::Short);
        assert_eq!(devmode.color(), PrintColor::Gray);
        // 私有部分和长度不变
        assert_eq!(devmode.bytes.len(), 224);
        assert_eq!(read_u16(&devmode.bytes, OFF_DRIVER_EXTRA), 4);
    }

    #[test]
    fn choosing_a_paper_clears_the_custom_size_and_form_name_flags() {
        let mut devmode = DevMode::from_checked_bytes(&fake(220, 0, "x")).unwrap();
        devmode.set_flags(&[DM_PAPERLENGTH, DM_PAPERWIDTH, DM_FORMNAME], &[]);
        devmode
            .write(&DevModeEdit {
                paper_id: Some(11),
                ..DevModeEdit::default()
            })
            .unwrap();
        assert!(devmode.has(DM_PAPERSIZE));
        assert!(!devmode.has(DM_PAPERLENGTH));
        assert!(!devmode.has(DM_PAPERWIDTH));
        assert!(!devmode.has(DM_FORMNAME));
    }

    #[test]
    fn out_of_range_values_are_rejected_or_clamped() {
        let mut devmode = DevMode::from_checked_bytes(&fake(220, 0, "x")).unwrap();
        for bad_id in [0, -3, 40_000] {
            let edit = DevModeEdit {
                paper_id: Some(bad_id),
                ..DevModeEdit::default()
            };
            assert!(devmode.write(&edit).is_err(), "{bad_id}");
        }
        devmode
            .write(&DevModeEdit {
                copies: Some(5000),
                ..DevModeEdit::default()
            })
            .unwrap();
        assert_eq!(devmode.copies(), 999);
    }

    #[test]
    fn unset_fields_read_as_defaults() {
        let devmode = DevMode::from_checked_bytes(&fake(220, 0, "x")).unwrap();
        assert_eq!(devmode.paper_id(), None);
        assert_eq!(devmode.copies(), 1);
        assert!(!devmode.collate());
        assert_eq!(devmode.duplex(), PrintDuplex::None);
        assert_eq!(devmode.color(), PrintColor::Color);
    }

    #[test]
    fn base64_round_trips_the_bytes() {
        let devmode = DevMode::from_checked_bytes(&fake(220, 12, "打印机")).unwrap();
        let text = devmode.to_base64();
        let bytes = STANDARD.decode(&text).unwrap();
        assert_eq!(DevMode::from_checked_bytes(&bytes).unwrap(), devmode);
    }

    #[test]
    fn aligned_copy_keeps_the_bytes() {
        let devmode = DevMode::from_checked_bytes(&fake(220, 3, "x")).unwrap();
        let aligned = devmode.to_aligned();
        assert_eq!(aligned.bytes(), devmode.bytes.as_slice());
        assert_eq!(aligned.as_ptr().align_offset(4), 0);
    }

    // ---- 下面的用例要真的打印机（Microsoft Print to PDF）；没有就跳过 ----

    const PDF_PRINTER: &str = "Microsoft Print to PDF";

    fn pdf_printer_installed() -> bool {
        match super::super::printers::printer_info(PDF_PRINTER) {
            Ok(_) => true,
            Err(_) => {
                eprintln!("没有 {PDF_PRINTER}，跳过");
                false
            }
        }
    }

    #[test]
    fn driver_default_round_trips_through_untrusted_validation() {
        if !pdf_printer_installed() {
            return;
        }
        let default = DevMode::default_for(PDF_PRINTER).unwrap();
        assert!(!default.device_name().is_empty());
        let validated = DevMode::from_untrusted(PDF_PRINTER, &default.to_base64()).unwrap();
        assert_eq!(validated.device_name(), default.device_name());
    }

    #[test]
    fn devmode_from_another_device_is_rejected() {
        if !pdf_printer_installed() {
            return;
        }
        let other = fake(220, 0, "别的打印机");
        let error = DevMode::from_untrusted(PDF_PRINTER, &STANDARD.encode(other)).unwrap_err();
        assert!(matches!(error, PrintError::DevMode(_)), "{error:?}");
    }

    #[test]
    fn unknown_printer_has_no_default_settings() {
        let error = DevMode::default_for("不存在的打印机 MagPDF 测试").unwrap_err();
        assert!(matches!(error, PrintError::PrinterNotFound(_)), "{error:?}");
    }

    #[test]
    fn driver_accepts_paper_changes_and_tolerates_color_requests() {
        if !pdf_printer_installed() {
            return;
        }
        let mut devmode = DevMode::default_for(PDF_PRINTER).unwrap();
        // 11 是 DMPAPER_A5，Microsoft Print to PDF 有这个纸张。它是只出彩色的虚拟打印机，黑白的要求
        // 驱动会自己改回去：这不算出错，所以只核对纸张。
        devmode
            .apply(
                PDF_PRINTER,
                &DevModeEdit {
                    paper_id: Some(11),
                    color: Some(PrintColor::Gray),
                    ..DevModeEdit::default()
                },
            )
            .unwrap();
        assert_eq!(devmode.paper_id(), Some(11));
    }

    #[test]
    fn unknown_paper_is_rejected_by_apply() {
        if !pdf_printer_installed() {
            return;
        }
        let mut devmode = DevMode::default_for(PDF_PRINTER).unwrap();
        let before = devmode.clone();
        let error = devmode
            .apply(
                PDF_PRINTER,
                &DevModeEdit {
                    paper_id: Some(32_000),
                    ..DevModeEdit::default()
                },
            )
            .unwrap_err();
        assert!(matches!(error, PrintError::DevMode(_)), "{error:?}");
        assert_eq!(devmode, before, "出错时设置不变");
    }
}
