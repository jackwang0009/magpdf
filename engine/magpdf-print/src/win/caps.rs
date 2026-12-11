//! 打印机能做什么、纸张有多大：`DeviceCapabilitiesW` 问纸张列表和功能，`CreateICW` + `GetDeviceCaps` 问这份
//! 驱动设置下纸张实际的宽高、可打印区域和分辨率。

use magpdf_ipc::messages::PrinterPaper;
use windows::Win32::Graphics::Gdi::{
    CreateICW, DEVMODEW, DeleteDC, GetDeviceCaps, HDC, HORZRES, LOGPIXELSX, LOGPIXELSY,
    PHYSICALHEIGHT, PHYSICALOFFSETX, PHYSICALOFFSETY, PHYSICALWIDTH, VERTRES,
};
use windows::core::{PCWSTR, w};

use super::devmode::DevMode;
use super::os::last_error;
use super::wide::{from_wide, to_wide};
use crate::error::PrintError;
use crate::geometry::DeviceGeometry;

// winspool 的 `DeviceCapabilitiesW` 不在 `windows` crate 里，自己声明（用 raw-dylib，不要求系统里有 winspool.lib）。
#[link(name = "winspool.drv", kind = "raw-dylib", modifiers = "+verbatim")]
unsafe extern "system" {
    fn DeviceCapabilitiesW(
        device: *const u16,
        port: *const u16,
        capability: u16,
        output: *mut u16,
        devmode: *const DEVMODEW,
    ) -> i32;
}

// `DC_*`（wingdi.h）
const DC_PAPERS: u16 = 2;
const DC_PAPERSIZE: u16 = 3;
const DC_DUPLEX: u16 = 7;
const DC_PAPERNAMES: u16 = 16;
const DC_COPIES: u16 = 18;
const DC_COLLATE: u16 = 22;
const DC_COLORDEVICE: u16 = 32;

/// `DC_PAPERNAMES` 里每个纸张名占 64 个 UTF-16 字符。
const PAPER_NAME_CHARS: usize = 64;

/// 一台打印机在一份驱动设置下的功能。
#[derive(Debug, Clone, PartialEq)]
pub struct Capabilities {
    /// 支持的纸张，宽高是纵向放时的尺寸（pt）。
    pub papers: Vec<PrinterPaper>,
    pub duplex: bool,
    pub color: bool,
    pub collate: bool,
    /// 驱动一次最多能打几份，至少 1。
    pub max_copies: u32,
}

/// 查打印机的功能。`devmode` 是对话框里现在的驱动设置（纸张列表有时和它有关），没有就按驱动默认。
pub fn capabilities(printer: &str, devmode: Option<&DevMode>) -> Result<Capabilities, PrintError> {
    let name = to_wide(printer);
    let aligned = devmode.map(DevMode::to_aligned);
    let mode_ptr = aligned.as_ref().map_or(std::ptr::null(), |a| a.as_ptr());

    let query = |capability: u16, output: *mut u16| -> i32 {
        // SAFETY: name 以 NUL 结尾；端口传空（系统按打印机名找）；mode_ptr 是空指针或者指向按 4 字节对齐、
        // 长度等于 dmSize + dmDriverExtra 的已校验设置，aligned 在本函数返回前一直活着；output 是空指针
        // （只问数量）或者调用方按数量和元素大小准备好的可写缓冲区。
        unsafe {
            DeviceCapabilitiesW(
                name.as_ptr(),
                std::ptr::null(),
                capability,
                output,
                mode_ptr,
            )
        }
    };

    let count =
        |capability: u16| usize::try_from(query(capability, std::ptr::null_mut())).unwrap_or(0);

    let papers = {
        // 三个列表是一一对应的，各自的个数分别问，别信它们一样多：缓冲区按各自的个数开，免得驱动多写
        let n_ids = count(DC_PAPERS);
        let n_names = count(DC_PAPERNAMES);
        let n_sizes = count(DC_PAPERSIZE);
        let mut ids = vec![0u16; n_ids];
        let mut names = vec![0u16; n_names * PAPER_NAME_CHARS];
        let mut sizes = vec![0i32; n_sizes * 2];
        let got = if n_ids == 0 || n_names == 0 || n_sizes == 0 {
            0
        } else {
            let got_ids = query(DC_PAPERS, ids.as_mut_ptr());
            let got_names = query(DC_PAPERNAMES, names.as_mut_ptr());
            let got_sizes = query(DC_PAPERSIZE, sizes.as_mut_ptr().cast::<u16>());
            [got_ids, got_names, got_sizes]
                .into_iter()
                .map(|v| usize::try_from(v).unwrap_or(0))
                .min()
                .unwrap_or(0)
                .min(n_ids)
                .min(n_names)
                .min(n_sizes)
        };
        (0..got)
            .filter_map(|i| {
                let width = tenth_mm_to_pt(sizes[i * 2]);
                let height = tenth_mm_to_pt(sizes[i * 2 + 1]);
                // 驱动里“自定义尺寸”之类的条目没有固定大小，列出来也没法选
                if !(width > 0.0 && height > 0.0) {
                    return None;
                }
                let name = from_wide(&names[i * PAPER_NAME_CHARS..(i + 1) * PAPER_NAME_CHARS]);
                Some(PrinterPaper {
                    id: i32::from(ids[i]),
                    name,
                    width,
                    height,
                })
            })
            .collect()
    };

    let flag = |capability: u16| query(capability, std::ptr::null_mut()) > 0;
    let copies = query(DC_COPIES, std::ptr::null_mut());
    Ok(Capabilities {
        papers,
        duplex: flag(DC_DUPLEX),
        color: flag(DC_COLORDEVICE),
        collate: flag(DC_COLLATE),
        max_copies: u32::try_from(copies).unwrap_or(1).max(1),
    })
}

/// 0.1 mm 换成 pt。
fn tenth_mm_to_pt(value: i32) -> f32 {
    value as f32 / 10.0 / 25.4 * 72.0
}

/// 一个信息设备上下文，析构时删掉。
struct InfoContext(HDC);

impl Drop for InfoContext {
    fn drop(&mut self) {
        // SAFETY: 句柄是 CreateICW 返回的有效设备上下文，只在这里删除一次。
        let _ = unsafe { DeleteDC(self.0) };
    }
}

/// 这份驱动设置下，纸张实际的宽高、可打印区域和分辨率（打印预览和打印排版的依据）。
pub fn device_geometry(printer: &str, devmode: &DevMode) -> Result<DeviceGeometry, PrintError> {
    let name = to_wide(printer);
    let aligned = devmode.to_aligned();
    // SAFETY: "WINSPOOL" 是字面量；name 以 NUL 结尾；设置按 4 字节对齐、长度等于 dmSize + dmDriverExtra，
    // 是校验过的；调用期间它们都有效，CreateICW 不保存指针。
    let hdc = unsafe {
        CreateICW(
            w!("WINSPOOL"),
            PCWSTR(name.as_ptr()),
            PCWSTR::null(),
            Some(aligned.as_ptr()),
        )
    };
    if hdc.0.is_null() {
        return Err(PrintError::from_os("读取打印机的纸张尺寸", last_error()));
    }
    let context = InfoContext(hdc);
    let get = |index| {
        // SAFETY: context 里是有效的信息设备上下文，在本闭包的使用期间不会被删除。
        unsafe { GetDeviceCaps(Some(context.0), index) }
    };
    let to_u32 = |value: i32| u32::try_from(value).unwrap_or(0);
    DeviceGeometry::new(
        [to_u32(get(LOGPIXELSX)), to_u32(get(LOGPIXELSY))],
        [to_u32(get(PHYSICALWIDTH)), to_u32(get(PHYSICALHEIGHT))],
        [get(PHYSICALOFFSETX), get(PHYSICALOFFSETY)],
        [to_u32(get(HORZRES)), to_u32(get(VERTRES))],
    )
    .ok_or_else(|| {
        PrintError::Other(format!(
            "打印机“{printer}”报告的纸张尺寸不合理，没法排版，请检查驱动是否装好"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::win::devmode::DevModeEdit;

    const PDF_PRINTER: &str = "Microsoft Print to PDF";

    fn installed() -> bool {
        let found = crate::win::printer_info(PDF_PRINTER).is_ok();
        if !found {
            eprintln!("没有 {PDF_PRINTER}，跳过");
        }
        found
    }

    #[test]
    fn paper_sizes_are_converted_from_tenths_of_a_millimetre() {
        // A4：210 × 297 mm
        assert!((tenth_mm_to_pt(2100) - 595.28).abs() < 0.01);
        assert!((tenth_mm_to_pt(2970) - 841.89).abs() < 0.01);
        assert_eq!(tenth_mm_to_pt(0), 0.0);
    }

    #[test]
    fn print_to_pdf_lists_a4_and_letter() {
        if !installed() {
            return;
        }
        let caps = capabilities(PDF_PRINTER, None).unwrap();
        let a4 = caps.papers.iter().find(|p| p.id == 9).expect("驱动应有 A4");
        assert!((a4.width - 595.3).abs() < 1.0, "{a4:?}");
        assert!((a4.height - 841.9).abs() < 1.0, "{a4:?}");
        assert!(!a4.name.is_empty());
        let letter = caps
            .papers
            .iter()
            .find(|p| p.id == 1)
            .expect("驱动应有 Letter");
        assert!((letter.width - 612.0).abs() < 1.0, "{letter:?}");
        assert!(caps.max_copies >= 1);
    }

    #[test]
    fn geometry_follows_the_chosen_paper() {
        if !installed() {
            return;
        }
        let mut devmode = DevMode::default_for(PDF_PRINTER).unwrap();
        devmode
            .apply(
                PDF_PRINTER,
                &DevModeEdit {
                    paper_id: Some(9),
                    ..DevModeEdit::default()
                },
            )
            .unwrap();
        let a4 = device_geometry(PDF_PRINTER, &devmode).unwrap();
        let [width, height] = a4.paper_pt();
        assert!((width - 595.3).abs() < 1.0, "{width}");
        assert!((height - 841.9).abs() < 1.0, "{height}");
        devmode
            .apply(
                PDF_PRINTER,
                &DevModeEdit {
                    paper_id: Some(11),
                    ..DevModeEdit::default()
                },
            )
            .unwrap();
        let a5 = device_geometry(PDF_PRINTER, &devmode).unwrap();
        let [width, height] = a5.paper_pt();
        assert!((width - 419.5).abs() < 1.0, "{width}");
        assert!((height - 595.3).abs() < 1.0, "{height}");
        // 可打印区域在纸张之内
        let [left, top, right, bottom] = a5.printable_pt();
        assert!(left >= 0.0 && top >= 0.0 && right <= width + 0.5 && bottom <= height + 0.5);
    }
}
