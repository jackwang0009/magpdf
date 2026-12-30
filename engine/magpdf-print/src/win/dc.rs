//! 打印设备上下文：一台打印机上的一次打印任务（`CreateDCW`、`StartDocW`、`StartPage`、`EndPage`、`EndDoc`）。
//!
//! 设备坐标的原点是可打印区域的左上角，不是纸的左上角；纸张坐标换成设备坐标在 [`crate::geometry`] 里做。
//! 一页的内容可以用两种办法送过去：
//! - 位图：[`PrintDc::blit_bgra`] 用 `StretchDIBits` 把一块 BGRA 位图画到设备矩形上；
//! - 矢量：[`PrintDc::render_page`]（要开 `pdfium` 特性）让 PDFium 直接用 `FPDF_RenderPage` 往设备上画。
//!
//! 每张纸打印多页时页面的边框由 [`PrintDc::frame`] 画。

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::Win32::Foundation::{COLORREF, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, COLORONCOLOR, CreateDCW, CreateSolidBrush,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, FillRect, GDI_ERROR, GetDeviceCaps, HDC, HORZRES,
    LOGPIXELSX, LOGPIXELSY, PHYSICALHEIGHT, PHYSICALOFFSETX, PHYSICALOFFSETY, PHYSICALWIDTH,
    SRCCOPY, SetStretchBltMode, StretchDIBits, VERTRES,
};
use windows::Win32::Storage::Xps::{AbortDoc, DOCINFOW, EndDoc, EndPage, StartDocW, StartPage};
use windows::core::{PCWSTR, w};

use super::devmode::DevMode;
use super::os::last_error;
use super::wide::to_wide;
use crate::error::PrintError;
use crate::geometry::{DeviceGeometry, FRAME_GRAY, PixelBox, frame_edges, line_px};
use crate::sheet::BORDER_WIDTH_PT;

/// 任务走到哪一步了。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    /// 还没 `StartDoc`，或者已经 `EndDoc` / `AbortDoc`。
    Idle,
    /// `StartDoc` 之后、`StartPage` 之前（或者 `EndPage` 之后）。
    InDocument,
    /// `StartPage` 之后、`EndPage` 之前：可以画。
    InPage,
}

/// 一台打印机的打印设备上下文。丢弃时：任务没结束就 `AbortDoc`（后台处理程序会丢掉这个任务，不会打出半份），
/// 然后删掉设备上下文。
#[derive(Debug)]
pub struct PrintDc {
    hdc: HDC,
    geometry: DeviceGeometry,
    state: State,
}

impl PrintDc {
    /// 按已经校验过的驱动设置打开打印机的设备上下文。
    pub fn create(printer: &str, devmode: &DevMode) -> Result<Self, PrintError> {
        let name = to_wide(printer);
        let aligned = devmode.to_aligned();
        // SAFETY: "WINSPOOL" 是字面量；name 以 NUL 结尾；设置按 4 字节对齐、长度等于 dmSize + dmDriverExtra，
        // 是驱动校验过的；调用期间它们都有效，CreateDCW 不保存指针。
        let hdc = unsafe {
            CreateDCW(
                w!("WINSPOOL"),
                PCWSTR(name.as_ptr()),
                PCWSTR::null(),
                Some(aligned.as_ptr()),
            )
        };
        if hdc.0.is_null() {
            return Err(PrintError::from_os("打开打印机", last_error()));
        }
        // 先把句柄交给 Self：下面读尺寸失败时由 Drop 删掉。
        let mut dc = Self {
            hdc,
            geometry: DeviceGeometry {
                dpi: [1, 1],
                paper_px: [1, 1],
                origin_px: [0, 0],
                printable_px: [1, 1],
            },
            state: State::Idle,
        };
        dc.geometry = dc.read_geometry(printer)?;
        Ok(dc)
    }

    fn read_geometry(&self, printer: &str) -> Result<DeviceGeometry, PrintError> {
        let get = |index| {
            // SAFETY: self.hdc 是 CreateDCW 返回的有效设备上下文，在 self 存活期间不会被删除。
            unsafe { GetDeviceCaps(Some(self.hdc), index) }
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

    /// 这台打印机在这份驱动设置下的纸张、可打印区域和分辨率。
    pub fn geometry(&self) -> DeviceGeometry {
        self.geometry
    }

    /// 开始一个打印任务，返回它在系统打印队列里的任务编号。`title` 是打印队列里显示的任务名；`output` 是打印到
    /// 文件的打印机要写的文件，别的打印机传 `None`。
    pub fn start_doc(&mut self, title: &str, output: Option<&Path>) -> Result<u32, PrintError> {
        if self.state != State::Idle {
            return Err(PrintError::Other("打印任务已经开始了".to_owned()));
        }
        let title = to_wide(title);
        let output: Option<Vec<u16>> = output.map(|path| {
            path.as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect()
        });
        let info = DOCINFOW {
            cbSize: i32::try_from(size_of::<DOCINFOW>()).unwrap_or(0),
            lpszDocName: PCWSTR(title.as_ptr()),
            lpszOutput: output
                .as_ref()
                .map_or(PCWSTR::null(), |wide| PCWSTR(wide.as_ptr())),
            lpszDatatype: PCWSTR::null(),
            fwType: 0,
        };
        // SAFETY: hdc 有效；info 里的两个字符串以 NUL 结尾，title 和 output 在调用期间都有效，
        // StartDocW 在返回前复制它们，不保存指针。
        let job = unsafe { StartDocW(self.hdc, &info) };
        if job <= 0 {
            return Err(PrintError::from_os("开始打印任务", last_error()));
        }
        self.state = State::InDocument;
        Ok(job.unsigned_abs())
    }

    /// 开始新的一页。
    pub fn start_page(&mut self) -> Result<(), PrintError> {
        if self.state != State::InDocument {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        // SAFETY: hdc 有效，任务已经开始。
        if unsafe { StartPage(self.hdc) } <= 0 {
            return Err(PrintError::from_os("开始新的一页", last_error()));
        }
        self.state = State::InPage;
        Ok(())
    }

    /// 这一页画完了，送出去。
    pub fn end_page(&mut self) -> Result<(), PrintError> {
        if self.state != State::InPage {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        self.state = State::InDocument;
        // SAFETY: hdc 有效，这一页已经开始。
        if unsafe { EndPage(self.hdc) } <= 0 {
            return Err(PrintError::from_os("送出一页", last_error()));
        }
        Ok(())
    }

    /// 整个任务结束，交给后台处理程序打印。
    pub fn end_doc(&mut self) -> Result<(), PrintError> {
        if self.state != State::InDocument {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        self.state = State::Idle;
        // SAFETY: hdc 有效，任务已经开始，最后一页已经结束。
        if unsafe { EndDoc(self.hdc) } <= 0 {
            return Err(PrintError::from_os("结束打印任务", last_error()));
        }
        Ok(())
    }

    /// 取消没做完的任务，后台处理程序会丢掉它。任务没开始或者已经结束时什么也不做。
    pub fn abort(&mut self) {
        if self.state == State::Idle {
            return;
        }
        self.state = State::Idle;
        // SAFETY: hdc 有效，任务已经开始。
        unsafe { AbortDoc(self.hdc) };
    }

    /// 把一块 BGRA 位图（自顶向下）画到设备矩形 `dest` 上，大小不一样时按整数倍或者就近取点拉伸。
    /// `stride` 是位图每行的字节数，至少 `width * 4`。
    pub fn blit_bgra(
        &self,
        pixels: &[u8],
        width: u32,
        height: u32,
        stride: usize,
        dest: PixelBox,
    ) -> Result<(), PrintError> {
        if self.state != State::InPage {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        let row_bytes = usize::try_from(width).unwrap_or(0).saturating_mul(4);
        let rows = usize::try_from(height).unwrap_or(0);
        let enough = rows > 0
            && row_bytes > 0
            && stride >= row_bytes
            && pixels.len() >= stride * (rows - 1) + row_bytes;
        let (Ok(src_width), Ok(src_height)) = (i32::try_from(width), i32::try_from(height)) else {
            return Err(PrintError::Other("要打印的位图尺寸不合法".to_owned()));
        };
        if !enough || dest.is_empty() {
            return Err(PrintError::Other("要打印的位图尺寸不合法".to_owned()));
        }
        // DIB 的每一行必须紧挨着（32 位像素本来就是 4 字节对齐），有行尾填充的先压紧
        let packed: Vec<u8>;
        let bits: &[u8] = if stride == row_bytes {
            &pixels[..row_bytes * rows]
        } else {
            packed = pixels
                .chunks(stride)
                .take(rows)
                .flat_map(|row| row[..row_bytes].iter().copied())
                .collect();
            &packed
        };
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: u32::try_from(size_of::<BITMAPINFOHEADER>()).unwrap_or(0),
                biWidth: src_width,
                // 负数：自顶向下
                biHeight: -src_height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..BITMAPINFOHEADER::default()
            },
            ..BITMAPINFO::default()
        };
        // SAFETY: hdc 有效、页面已经开始；bits 是 width * height 个 BGRA 像素，每行紧挨着，和 info 里写的
        // 宽、高、32 位、自顶向下一致，调用期间不会被改动或释放。
        let copied = unsafe {
            SetStretchBltMode(self.hdc, COLORONCOLOR);
            StretchDIBits(
                self.hdc,
                dest.left,
                dest.top,
                dest.width(),
                dest.height(),
                0,
                0,
                src_width,
                src_height,
                Some(bits.as_ptr().cast::<c_void>()),
                &info,
                DIB_RGB_COLORS,
                SRCCOPY,
            )
        };
        if copied == 0 || copied == GDI_ERROR {
            return Err(PrintError::from_os("把页面图像送到打印机", last_error()));
        }
        Ok(())
    }

    /// 让 PDFium 用矢量把一页画到设备上（文字和线条由打印机驱动输出，不变成位图）。
    /// `placement` 是页面在设备坐标里的矩形（像素，原点在可打印区域左上角），伸出可打印区域的部分设备会裁掉。
    ///
    /// 页面的左上角在设备原点的右边或者下边时（小页在大纸上居中、适合纸张时长宽比不一样、一张纸上排几页），
    /// 不直接把这个位置交给 PDFium，而是先把设备的原点挪过去、让它从 (0, 0) 画：带模板图（`/ImageMask` 的图像）、
    /// 特殊混合模式、很多蒙版的页，`FPDF_RenderPage` 不直接往设备上画，先画成一张和页面一样大的位图——页面在
    /// 位图里按起点往右下挪，位图却贴在设备的 (0, 0)，起点是正数的那一边就被位图的边裁掉，打不全。起点是负数
    /// 的那一边（物理打印机的可打印区域比纸小，页面从设备原点的左上方开始）它画得对，照原样交给它。
    #[cfg(feature = "pdfium")]
    pub fn render_page(
        &self,
        page: &pdfium_sys::Page<'_>,
        placement: PixelBox,
        rotation: pdfium_sys::Rotation,
        flags: pdfium_sys::RenderFlags,
    ) -> Result<(), PrintError> {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::Graphics::Gdi::SetViewportOrgEx;

        if self.state != State::InPage {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        // SAFETY: self.hdc 是 CreateDCW 返回的有效设备上下文，在 self 存活期间不会被删除；这里借出的
        // `DeviceContext` 只活到本函数返回，期间只有当前线程用它。
        let dc = unsafe { pdfium_sys::DeviceContext::borrow_raw(self.hdc.0) };
        let origin = POINT {
            x: placement.left.max(0),
            y: placement.top.max(0),
        };
        let moved = origin.x != 0 || origin.y != 0;
        let mut before = POINT::default();
        if moved {
            // SAFETY: hdc 有效（同上）；`before` 是本函数里的局部变量，调用期间有效。映射模式是默认的
            // MM_TEXT，视口原点的单位就是设备像素。
            let set =
                unsafe { SetViewportOrgEx(self.hdc, origin.x, origin.y, Some(&raw mut before)) };
            if !set.as_bool() {
                return Err(PrintError::from_os("摆放页面", last_error()));
            }
        }
        let rendered = page.render_to_dc(
            &dc,
            pdfium_sys::Placement {
                x: placement.left - origin.x,
                y: placement.top - origin.y,
                width: placement.width(),
                height: placement.height(),
            },
            rotation,
            flags,
        );
        if moved {
            // SAFETY: hdc 有效。原点一定要挪回去：后面的页、分条的位图都按设备坐标画。
            let reset = unsafe { SetViewportOrgEx(self.hdc, before.x, before.y, None) };
            if !reset.as_bool() {
                return Err(PrintError::from_os("摆放页面", last_error()));
            }
        }
        rendered.map_err(|_| PrintError::Other("把页面送到打印机失败".to_owned()))
    }

    /// 给页面画边框（每张纸打印多页时）：0.25 pt、50% 灰，设备上至少一个点宽，画在 `rect`（设备坐标）内侧。
    /// 预览里画的是同样的框（`crate::render::frame_preview`）。
    pub fn frame(&self, rect: PixelBox) -> Result<(), PrintError> {
        if self.state != State::InPage {
            return Err(PrintError::Other("打印任务的页面顺序不对".to_owned()));
        }
        if rect.is_empty() {
            return Ok(());
        }
        let thickness = self
            .geometry
            .dpi
            .map(|dpi| line_px(BORDER_WIDTH_PT, f64::from(dpi) / 72.0));
        let gray = u32::from(FRAME_GRAY);
        // SAFETY: 只按颜色建一个画刷。
        let brush = unsafe { CreateSolidBrush(COLORREF(gray | gray << 8 | gray << 16)) };
        if brush.is_invalid() {
            return Err(PrintError::from_os("画边框", last_error()));
        }
        let mut filled = true;
        for edge in frame_edges(rect, thickness) {
            let edge = RECT {
                left: edge.left,
                top: edge.top,
                right: edge.right,
                bottom: edge.bottom,
            };
            // SAFETY: hdc、brush 有效；edge 是本地变量，调用期间有效。
            filled &= unsafe { FillRect(self.hdc, &raw const edge, brush) } != 0;
        }
        // SAFETY: brush 是上面建的，没有选进设备上下文，用完删掉。
        let _ = unsafe { DeleteObject(brush.into()) };
        if filled {
            Ok(())
        } else {
            Err(PrintError::from_os("画边框", last_error()))
        }
    }
}

impl Drop for PrintDc {
    fn drop(&mut self) {
        self.abort();
        // SAFETY: hdc 是 CreateDCW 返回的有效设备上下文，只在这里删除一次。
        let _ = unsafe { DeleteDC(self.hdc) };
    }
}
