//! 把整页按指定的矩形和旋转画到位图或 Windows 设备上下文（打印机）上，打印和打印预览用（方案 9.4）。
//!
//! 对应 `FPDF_RenderPageBitmap` / `FPDF_RenderPage` 的 `(start_x, start_y, size_x, size_y, rotate)`：整页画在输出
//! 坐标系的 `(x, y)`–`(x + width, y + height)` 这个矩形里，落在输出范围之外的部分由 PDFium 裁掉；`rotate` 是
//! 页面在自己的 `/Rotate` 之上再转几个 90°，`width`、`height` 是转过之后的尺寸。位图只留下和输出相交的那一块，
//! 所以页面比纸张大、左上角是负数都可以，不用为了它开一块大位图。

use std::ffi::c_int;

use crate::bitmap::Bitmap;
use crate::error::{Error, Result};
use crate::page::{Page, RenderFlags};
use crate::raw;

/// 页面在输出坐标系里占的矩形：左上角可以是负数，宽高是转过之后的尺寸，必须是正数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placement {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// 页面在自己的 `/Rotate` 之上再转多少。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Rotation {
    #[default]
    None,
    /// 顺时针 90°。
    Clockwise90,
    /// 180°。
    Half,
    /// 逆时针 90°（驱动的“横向”也是这个方向）。
    CounterClockwise90,
}

impl Rotation {
    /// `FPDF_RenderPage*` 的 `rotate` 参数：0 不转，1 顺时针 90°，2 转 180°，3 逆时针 90°。
    pub const fn quarter_turns(self) -> c_int {
        match self {
            Self::None => 0,
            Self::Clockwise90 => 1,
            Self::Half => 2,
            Self::CounterClockwise90 => 3,
        }
    }
}

impl Placement {
    fn check(self) -> Result<Self> {
        if self.width > 0 && self.height > 0 {
            Ok(self)
        } else {
            Err(Error::InvalidSize {
                width: u32::try_from(self.width).unwrap_or(0),
                height: u32::try_from(self.height).unwrap_or(0),
            })
        }
    }
}

/// 渲染到一块 `bitmap_width × bitmap_height` 的 BGRA 位图：先用 `background`（`0xAARRGGBB`）铺底，再把整页画在
/// `placement` 里。位图的坐标原点是它自己的左上角。
pub fn render_placed(
    page: &Page<'_>,
    bitmap_width: u32,
    bitmap_height: u32,
    placement: Placement,
    rotation: Rotation,
    flags: RenderFlags,
    background: u32,
) -> Result<Bitmap> {
    let placement = placement.check()?;
    let (w, h) = match (
        c_int::try_from(bitmap_width),
        c_int::try_from(bitmap_height),
    ) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => (w, h),
        _ => {
            return Err(Error::InvalidSize {
                width: bitmap_width,
                height: bitmap_height,
            });
        }
    };
    let format = c_int::try_from(raw::FPDFBitmap_BGRA).unwrap_or(4);
    // SAFETY: 尺寸为正；first_scan 为 NULL 时 PDFium 自己分配缓冲区，stride 传 0 由它计算。
    let bitmap = unsafe { raw::FPDFBitmap_CreateEx(w, h, format, std::ptr::null_mut(), 0) };
    if bitmap.is_null() {
        return Err(Error::Bitmap {
            width: bitmap_width,
            height: bitmap_height,
        });
    }
    // SAFETY: bitmap 与 page 均有效；整页画在 placement 里，落在位图之外的部分由 PDFium 裁掉；flags 为 PDFium
    // 定义的位组合。读取缓冲区后立即销毁位图，数据已复制出来。
    let data = unsafe {
        raw::FPDFBitmap_FillRect(bitmap, 0, 0, w, h, background);
        raw::FPDF_RenderPageBitmap(
            bitmap,
            page.raw_handle(),
            placement.x,
            placement.y,
            placement.width,
            placement.height,
            rotation.quarter_turns(),
            c_int::try_from(flags.0).unwrap_or(0),
        );
        let stride = usize::try_from(raw::FPDFBitmap_GetStride(bitmap)).unwrap_or(0);
        let buffer = raw::FPDFBitmap_GetBuffer(bitmap).cast::<u8>();
        let len = stride * bitmap_height as usize;
        let data = std::slice::from_raw_parts(buffer, len).to_vec();
        raw::FPDFBitmap_Destroy(bitmap);
        (stride, data)
    };
    Ok(Bitmap::new(bitmap_width, bitmap_height, data.0, data.1))
}

#[cfg(windows)]
pub use device::DeviceContext;

#[cfg(windows)]
mod device {
    use std::ffi::c_void;
    use std::marker::PhantomData;

    use super::{Page, Placement, RenderFlags, Result, Rotation, c_int, raw};
    use crate::error::Error;

    /// 借来的一个 Windows 设备上下文（`HDC`，打印机的设备上下文），寿命 `'a` 内不会被关闭。
    #[derive(Debug, Clone, Copy)]
    pub struct DeviceContext<'a> {
        hdc: raw::HDC,
        _borrow: PhantomData<&'a ()>,
    }

    impl DeviceContext<'_> {
        /// # Safety
        /// `hdc` 必须是有效的设备上下文句柄，并且在返回值（和它借出去的引用）存活期间不被删除、不被别的线程
        /// 同时使用。
        pub unsafe fn borrow_raw(hdc: *mut c_void) -> Self {
            Self {
                hdc: hdc.cast(),
                _borrow: PhantomData,
            }
        }
    }

    impl Page<'_> {
        /// 把整页用矢量画到设备上下文上（`FPDF_RenderPage`）：文字和路径交给设备（打印机驱动）输出，不先变成
        /// 位图。`placement` 是设备坐标（像素，原点是设备上下文自己的原点），超出设备可画范围的部分由设备裁掉。
        pub fn render_to_dc(
            &self,
            dc: &DeviceContext<'_>,
            placement: Placement,
            rotation: Rotation,
            flags: RenderFlags,
        ) -> Result<()> {
            let placement = placement.check()?;
            // SAFETY: page 有效；dc 的有效性由 `DeviceContext::borrow_raw` 的调用方保证，借用寿命盖住本次调用；
            // flags 为 PDFium 定义的位组合。
            let ok = unsafe {
                raw::FPDF_RenderPage(
                    dc.hdc,
                    self.raw_handle(),
                    placement.x,
                    placement.y,
                    placement.width,
                    placement.height,
                    rotation.quarter_turns(),
                    c_int::try_from(flags.0).unwrap_or(0),
                )
            };
            if ok == 0 {
                Err(Error::RenderToDevice)
            } else {
                Ok(())
            }
        }
    }
}
