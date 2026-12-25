//! 按页面坐标矩形渲染一块"瓦片"（V06 进程架构原型，方案 7 的 512×512 瓦片）。
//!
//! [`Page::render_to_size`](crate::Page::render_to_size) 只能渲染整页；瓦片要求只渲染页面上的一个区域，
//! 并且按设备像素对齐。PDFium 的 `FPDF_RenderPageBitmap` 用 (start_x, start_y, size_x, size_y, rotate) 指定
//! 整页在输出位图坐标系里占的矩形，位图只留下和它相交的部分：把整页往左上方挪到 (-x, -y)，
//! 位图里剩下的正好是整页上从 (x, y) 开始的那一块。

use std::ffi::c_int;

use crate::bitmap::Bitmap;
use crate::error::{Error, Result};
use crate::geom::{Matrix, Rect};
use crate::object::ObjectKind;
use crate::page::{Page, RenderFlags};
use crate::raw;

/// 瓦片像素尺寸：方案 7 规定 512×512 设备像素。
pub const TILE_SIZE: u32 = 512;

/// 整页渲染参数：页面在给定缩放下的设备像素尺寸。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageSurface {
    /// 整页像素宽度（含页面旋转后的显示方向）。
    pub width: u32,
    /// 整页像素高度。
    pub height: u32,
}

impl PageSurface {
    /// 按缩放倍数计算整页像素尺寸，至少 1 像素。
    ///
    /// [`Page::width`] 和 [`Page::height`] 已经是按页面旋转换好的显示尺寸，这里不用再换。
    pub fn new(page: &Page<'_>, scale: f32) -> Self {
        Self::of_size(page.width(), page.height(), scale)
    }

    /// 同 [`PageSurface::new`]，页面的显示尺寸（pt）直接给：已经从页面上读到了尺寸、不想再碰页面的时候用
    /// （`render.region` 在分配位图之前先把要画的像素数算出来）。
    pub fn of_size(width: f32, height: f32, scale: f32) -> Self {
        Self {
            width: (width * scale).round().max(1.0) as u32,
            height: (height * scale).round().max(1.0) as u32,
        }
    }
}

/// 整页像素网格上的一块矩形：左上角 `(x, y)`，大小 `width × height`，单位是设备像素。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl PixelRect {
    /// 左上角在 `(x, y)` 的一块标准瓦片（[`TILE_SIZE`] 见方）。
    pub const fn tile(x: u32, y: u32) -> Self {
        Self {
            x,
            y,
            width: TILE_SIZE,
            height: TILE_SIZE,
        }
    }
}

/// 从整页上取 `rect` 这一块像素，BGRA、自顶向下。
///
/// 超出整页的部分保持 `background` 色（`0xAARRGGBB`，通常是白色），瓦片边缘由此补齐到完整尺寸。
/// 返回的位图宽高总是等于请求的 `rect.width × rect.height`。
pub fn render_rect(
    page: &Page<'_>,
    surface: PageSurface,
    rect: PixelRect,
    flags: RenderFlags,
    background: u32,
) -> Result<Bitmap> {
    let PixelRect {
        x,
        y,
        width,
        height,
    } = rect;
    let (w, h) = match (c_int::try_from(width), c_int::try_from(height)) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => (w, h),
        _ => return Err(Error::InvalidSize { width, height }),
    };
    // start_x/start_y 是"整页的左上角在输出位图里的位置"。瓦片从整页的 (x, y) 开始，
    // 所以整页要往左上方挪 (x, y)，传进去的是负数。
    let (sx, sy) = match (c_int::try_from(x), c_int::try_from(y)) {
        (Ok(x), Ok(y)) => (-x, -y),
        _ => {
            return Err(Error::InvalidSize {
                width: x,
                height: y,
            });
        }
    };
    let (sw, sh) = match (
        c_int::try_from(surface.width),
        c_int::try_from(surface.height),
    ) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => (w, h),
        _ => {
            return Err(Error::InvalidSize {
                width: surface.width,
                height: surface.height,
            });
        }
    };
    let format = c_int::try_from(raw::FPDFBitmap_BGRA).unwrap_or(4);
    // SAFETY: 尺寸为正；first_scan 为 NULL 时 PDFium 自己分配缓冲区，stride 传 0 由它计算。
    let bitmap = unsafe { raw::FPDFBitmap_CreateEx(w, h, format, std::ptr::null_mut(), 0) };
    if bitmap.is_null() {
        return Err(Error::Bitmap { width, height });
    }
    // SAFETY: bitmap 与 page 均有效；整页画在输出位图坐标系的 (sx, sy)–(sx+sw, sy+sh) 上，落在位图之外的
    // 部分由 PDFium 裁掉；flags 为 PDFium 定义的位组合。读取缓冲区后立即销毁位图，数据已复制出来。
    let data = unsafe {
        raw::FPDFBitmap_FillRect(bitmap, 0, 0, w, h, background);
        raw::FPDF_RenderPageBitmap(
            bitmap,
            page.raw_handle(),
            sx,
            sy,
            sw,
            sh,
            0,
            flags.0 as c_int,
        );
        let stride = usize::try_from(raw::FPDFBitmap_GetStride(bitmap)).unwrap_or(0);
        let buffer = raw::FPDFBitmap_GetBuffer(bitmap).cast::<u8>();
        let len = stride * height as usize;
        let data = std::slice::from_raw_parts(buffer, len).to_vec();
        raw::FPDFBitmap_Destroy(bitmap);
        (stride, data)
    };
    Ok(Bitmap::new(width, height, data.0, data.1))
}

/// 照 `matrix` 把页面画到 `width × height` 像素的位图上（`FPDF_RenderPageBitmapWithMatrix`）：`matrix` 把页面的显示
/// 坐标（左上角原点、y 向下、单位 pt，页面旋转已经算在里面，和 [`PageGeometry::display_matrix`](crate::PageGeometry::display_matrix)
/// 一样）换成位图的像素，超出位图的部分裁掉。背景是 `background`（`0xAARRGGBB`），给全透明时位图里是没有预乘的
/// BGRA。
pub fn render_with_matrix(
    page: &Page<'_>,
    width: u32,
    height: u32,
    matrix: Matrix,
    flags: RenderFlags,
    background: u32,
) -> Result<Bitmap> {
    let (w, h) = match (c_int::try_from(width), c_int::try_from(height)) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => (w, h),
        _ => return Err(Error::InvalidSize { width, height }),
    };
    let matrix = raw::FS_MATRIX {
        a: matrix.a,
        b: matrix.b,
        c: matrix.c,
        d: matrix.d,
        e: matrix.e,
        f: matrix.f,
    };
    let clip = raw::FS_RECTF {
        left: 0.0,
        top: 0.0,
        right: width as f32,
        bottom: height as f32,
    };
    let format = c_int::try_from(raw::FPDFBitmap_BGRA).unwrap_or(4);
    // SAFETY: 尺寸为正；first_scan 为 NULL 时 PDFium 自己分配缓冲区，stride 传 0 由它计算。
    let bitmap = unsafe { raw::FPDFBitmap_CreateEx(w, h, format, std::ptr::null_mut(), 0) };
    if bitmap.is_null() {
        return Err(Error::Bitmap { width, height });
    }
    // SAFETY: bitmap 与 page 均有效；matrix、clip 在调用期间有效，clip 是整张位图；flags 为 PDFium 定义的位组合。
    // 读取缓冲区后立即销毁位图，数据已复制出来。
    let data = unsafe {
        raw::FPDFBitmap_FillRect(bitmap, 0, 0, w, h, background);
        raw::FPDF_RenderPageBitmapWithMatrix(
            bitmap,
            page.raw_handle(),
            &raw const matrix,
            &raw const clip,
            flags.0 as c_int,
        );
        let stride = usize::try_from(raw::FPDFBitmap_GetStride(bitmap)).unwrap_or(0);
        let buffer = raw::FPDFBitmap_GetBuffer(bitmap).cast::<u8>();
        let len = stride * height as usize;
        let data = std::slice::from_raw_parts(buffer, len).to_vec();
        raw::FPDFBitmap_Destroy(bitmap);
        (stride, data)
    };
    Ok(Bitmap::new(width, height, data.0, data.1))
}

/// 把 `page` 照 [`render_rect`] 的取景叠画到画好的 `bitmap` 上，不填底色：`bitmap` 是整页上左上角在 `origin` 的那一块
/// （BGRA、自顶向下），尺寸就是位图的尺寸。给画好的页面上叠表单域用（另一份页面，尺寸和旋转要和原页一样）。
pub fn draw_over(
    bitmap: &mut Bitmap,
    page: &Page<'_>,
    surface: PageSurface,
    origin: (u32, u32),
    flags: RenderFlags,
) -> Result<()> {
    let (x, y) = negated(origin)?;
    let (sw, sh) = c_size(surface.width, surface.height)?;
    with_bitmap_over(bitmap, |target| {
        // SAFETY: target 盖在位图的缓冲区上，page 有效；整页画在 (x, y)–(x+sw, y+sh) 上，出了位图的部分裁掉；
        // flags 为 PDFium 定义的位组合。
        unsafe {
            raw::FPDF_RenderPageBitmap(
                target,
                page.raw_handle(),
                x,
                y,
                sw,
                sh,
                0,
                flags.0 as c_int,
            );
        }
    })
}

/// 同 [`draw_over`]，取景照 [`render_rect_in_strips`]（按矩阵画），导出图片叠表单域用。
pub fn draw_over_in_strips_view(
    bitmap: &mut Bitmap,
    page: &Page<'_>,
    surface: PageSurface,
    origin: (u32, u32),
    flags: RenderFlags,
) -> Result<()> {
    let matrix = strips_matrix(page, surface, origin)?;
    let clip = raw::FS_RECTF {
        left: 0.0,
        top: 0.0,
        right: bitmap.width() as f32,
        bottom: bitmap.height() as f32,
    };
    with_bitmap_over(bitmap, |target| {
        // SAFETY: target 盖在位图的缓冲区上，page 有效；matrix、clip 在调用期间有效，clip 是整张位图；
        // flags 为 PDFium 定义的位组合。
        unsafe {
            raw::FPDF_RenderPageBitmapWithMatrix(
                target,
                page.raw_handle(),
                &raw const matrix,
                &raw const clip,
                flags.0 as c_int,
            );
        }
    })
}

/// 在位图自己的缓冲区上开一张 PDFium 位图给 `draw` 画，画完销毁（缓冲区不受影响）。
fn with_bitmap_over(bitmap: &mut Bitmap, draw: impl FnOnce(raw::FPDF_BITMAP)) -> Result<()> {
    let (width, height) = (bitmap.width(), bitmap.height());
    let (w, h) = c_size(width, height)?;
    let stride =
        c_int::try_from(bitmap.stride()).map_err(|_| Error::InvalidSize { width, height })?;
    let format = c_int::try_from(raw::FPDFBitmap_BGRA).unwrap_or(4);
    let data = bitmap.bgra_mut();
    // SAFETY: Bitmap 保证缓冲区至少 stride * height 字节；在 PDFium 位图销毁之前只经由它访问，也不会移动。
    let target =
        unsafe { raw::FPDFBitmap_CreateEx(w, h, format, data.as_mut_ptr().cast(), stride) };
    if target.is_null() {
        return Err(Error::Bitmap { width, height });
    }
    draw(target);
    // SAFETY: target 是上面建的，只销毁一次；外部缓冲区不会被释放。
    unsafe { raw::FPDFBitmap_Destroy(target) };
    Ok(())
}

/// 正的尺寸换成 PDFium 要的整数。
fn c_size(width: u32, height: u32) -> Result<(c_int, c_int)> {
    match (c_int::try_from(width), c_int::try_from(height)) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => Ok((w, h)),
        _ => Err(Error::InvalidSize { width, height }),
    }
}

/// 整页左上角在位图里的位置：瓦片从整页的 (x, y) 开始，整页就往左上方挪 (x, y)。
fn negated((x, y): (u32, u32)) -> Result<(c_int, c_int)> {
    match (c_int::try_from(x), c_int::try_from(y)) {
        (Ok(x), Ok(y)) => Ok((-x, -y)),
        _ => Err(Error::InvalidSize {
            width: x,
            height: y,
        }),
    }
}

/// 分条画（和叠画）用的矩阵：整页铺满 `surface` 那么大的像素网格（和瓦片一样），再把 `origin` 挪到位图的左上角。
fn strips_matrix(
    page: &Page<'_>,
    surface: PageSurface,
    (x, y): (u32, u32),
) -> Result<raw::FS_MATRIX> {
    let (page_width, page_height) = (page.width(), page.height());
    if !(page_width > 0.0 && page_height > 0.0 && surface.width > 0 && surface.height > 0) {
        return Err(Error::InvalidSize {
            width: surface.width,
            height: surface.height,
        });
    }
    Ok(raw::FS_MATRIX {
        a: surface.width as f32 / page_width,
        b: 0.0,
        c: 0.0,
        d: surface.height as f32 / page_height,
        e: -(x as f32),
        f: -(y as f32),
    })
}

/// 分条画时每一条上下最多多画的行数，见 [`render_rect_in_strips`]。
const STRIP_MARGIN: u32 = 64;

/// 和 [`render_rect`] 一样取整页上 `rect` 这一块（BGRA、自顶向下，超出整页的部分是 `background`），但从上到下分成
/// 几条来画，每条画的像素不超过 `max_strip_pixels` 个（条高只有几行时会略超），画很大的图用。
///
/// 做法是整块只开一张位图，每画一条设一次剪切，页面到位图的变换不变：如果照打印那样每条单开小位图、把页面平移过去，
/// 坐标的舍入跟着变，细线和字在条的交界处对不上。PDFium 按对象的包围盒跳过剪切范围外的东西，抗锯齿出框的那一圈
/// 会漏掉，所以每条上下多画几行：下面多画的下一条重画，上面多画的换回上一条画好的。PDFium 临时要用的缓冲区只有
/// 剪切范围那么大，不跟着整页长。
///
/// 这样画，文字、路径、正放的图片怎么分条都和一次画完逐像素一样。斜着放的图片、渐变、Form、带透明度或混合模式的
/// 对象和注释要经过临时缓冲区，缓冲区的原点跟着剪切范围走，取样的舍入就变了。分条的位置会绕开它们（这一条提前在
/// 它上沿结束），绕得开就同样逐像素一样；它比一条还高、绕不开时只能从中间切，那里会和一次画完差一点（半透明、混合
/// 是一两个色阶，斜图是边缘像素的取样位置）。
pub fn render_rect_in_strips(
    page: &Page<'_>,
    surface: PageSurface,
    rect: PixelRect,
    flags: RenderFlags,
    background: u32,
    max_strip_pixels: u32,
) -> Result<Bitmap> {
    let PixelRect {
        x,
        y,
        width,
        height,
    } = rect;
    let too_big = || Error::Bitmap { width, height };
    let invalid = || Error::InvalidSize { width, height };
    let (w, h) = match (c_int::try_from(width), c_int::try_from(height)) {
        (Ok(w), Ok(h)) if w > 0 && h > 0 => (w, h),
        _ => return Err(invalid()),
    };
    let stride = usize::try_from(width)
        .ok()
        .and_then(|width| width.checked_mul(4))
        .ok_or_else(invalid)?;
    let stride_c = c_int::try_from(stride).map_err(|_| invalid())?;
    let len = stride
        .checked_mul(usize::try_from(height).map_err(|_| invalid())?)
        .ok_or_else(too_big)?;
    let matrix = strips_matrix(page, surface, (x, y))?;

    // 位图的内存自己分配：PDFium 直接画在里面，画完原样交出去，不用再拷一份。分不出来要报错，不能让进程崩掉。
    let mut data: Vec<u8> = Vec::new();
    data.try_reserve_exact(len).map_err(|_| too_big())?;
    data.resize(len, 0);
    let base = data.as_mut_ptr();
    let format = c_int::try_from(raw::FPDFBitmap_BGRA).unwrap_or(4);
    // SAFETY: base 指向 len = stride * height 字节，在位图销毁之前一直有效，也不会移动（这期间不再经由 `data`
    // 访问它）；宽、高为正，stride 是 width * 4。
    let bitmap = unsafe { raw::FPDFBitmap_CreateEx(w, h, format, base.cast(), stride_c) };
    if bitmap.is_null() {
        return Err(too_big());
    }
    // 一条连同上下多画的行最多 rows 行
    let rows = (max_strip_pixels / width).max(1);
    let (margin, body) = if rows < height {
        let margin = (rows / 8).clamp(2, STRIP_MARGIN);
        (margin, rows.saturating_sub(margin * 2).max(1))
    } else {
        (0, height)
    };
    let keep = if body < height {
        rows_to_keep_whole(page, surface, rect, flags)
    } else {
        Vec::new()
    };
    // 上面多画的那几行是上一条画好的结果，画之前先存在这里
    let mut saved = Vec::new();
    let mut top = 0;
    while top < height {
        let bottom = strip_bottom(top, body, height, &keep);
        let from = top.saturating_sub(margin);
        let to = bottom.saturating_add(margin).min(height);
        let (start, size) = (from as usize * stride, (top - from) as usize * stride);
        saved.clear();
        // SAFETY: [start, start + size) 是位图里 [from, top) 这几行，在 len 以内；PDFium 此刻没有在画。
        saved.extend_from_slice(unsafe { std::slice::from_raw_parts(base.add(start), size) });
        let clip = raw::FS_RECTF {
            left: 0.0,
            top: from as f32,
            right: width as f32,
            bottom: to as f32,
        };
        // SAFETY: bitmap 和 page 有效；填的范围和剪切范围都在位图里，行号不超过 height（放得进 c_int）；
        // matrix、clip 在调用期间有效；flags 为 PDFium 定义的位组合；换回去的就是刚存下的那一段。
        unsafe {
            raw::FPDFBitmap_FillRect(
                bitmap,
                0,
                from as c_int,
                w,
                (to - from) as c_int,
                background,
            );
            raw::FPDF_RenderPageBitmapWithMatrix(
                bitmap,
                page.raw_handle(),
                &raw const matrix,
                &raw const clip,
                flags.0 as c_int,
            );
            std::ptr::copy_nonoverlapping(saved.as_ptr(), base.add(start), size);
        }
        top = bottom;
    }
    // SAFETY: bitmap 是上面建的，只销毁一次；缓冲区是外部的，销毁位图不释放它。
    unsafe { raw::FPDFBitmap_Destroy(bitmap) };
    Ok(Bitmap::new(width, height, stride, data))
}

/// 从第 `top` 行开始的一条画到哪一行（不含）：最多 `rows` 行；`keep` 里在这一条中间开始、又要被切开的那一段，
/// 整段留给后面，这一条停在它上沿。
fn strip_bottom(top: u32, rows: u32, height: u32, keep: &[(u32, u32)]) -> u32 {
    let mut bottom = top.saturating_add(rows).min(height);
    // 停在一段的上沿可能又切开了另一段，要一直往上找到哪一段都不切开为止
    while let Some(start) = keep
        .iter()
        .filter(|&&(start, end)| top < start && start < bottom && bottom < end)
        .map(|&(start, _)| start)
        .min()
    {
        bottom = start;
    }
    bottom
}

/// 切开了会和一次画完差一点的东西（见 [`render_rect_in_strips`]）在位图里各占哪些行 `[起, 止)`。
fn rows_to_keep_whole(
    page: &Page<'_>,
    surface: PageSurface,
    rect: PixelRect,
    flags: RenderFlags,
) -> Vec<(u32, u32)> {
    let size = (
        c_int::try_from(surface.width).unwrap_or(c_int::MAX),
        c_int::try_from(surface.height).unwrap_or(c_int::MAX),
    );
    // 页面坐标里的一个框在位图里占的行，上下各多算两行抗锯齿
    let rows_of = |bounds: Rect| {
        let mut span: Option<(c_int, c_int)> = None;
        for (x, y) in [
            (bounds.left, bounds.bottom),
            (bounds.left, bounds.top),
            (bounds.right, bounds.bottom),
            (bounds.right, bounds.top),
        ] {
            let (mut device_x, mut device_y) = (0, 0);
            // SAFETY: page 有效，两个输出指针有效。
            let ok = unsafe {
                raw::FPDF_PageToDevice(
                    page.raw_handle(),
                    0,
                    0,
                    size.0,
                    size.1,
                    0,
                    f64::from(x),
                    f64::from(y),
                    &mut device_x,
                    &mut device_y,
                )
            };
            if ok != 0 {
                let (low, high) = span.unwrap_or((device_y, device_y));
                span = Some((low.min(device_y), high.max(device_y)));
            }
        }
        let (low, high) = span?;
        let clamp = |row: i64| row.clamp(0, i64::from(rect.height)) as u32;
        let start = clamp(i64::from(low) - 2 - i64::from(rect.y));
        let end = clamp(i64::from(high) + 3 - i64::from(rect.y));
        (start < end).then_some((start, end))
    };

    let mut out: Vec<(u32, u32)> = page
        .objects()
        .filter(|object| {
            // SAFETY: 对象句柄在页面打开期间有效。
            let transparent = unsafe { raw::FPDFPageObj_HasTransparency(object.raw_handle()) } != 0;
            match object.kind() {
                ObjectKind::Form | ObjectKind::Shading => true,
                ObjectKind::Image => {
                    transparent
                        || object.matrix().is_none_or(|m| {
                            let upright = m.b == 0.0 && m.c == 0.0;
                            let sideways = m.a == 0.0 && m.d == 0.0;
                            !(upright || sideways)
                        })
                }
                _ => transparent,
            }
        })
        .filter_map(|object| object.bounds().and_then(rows_of))
        .collect();

    if flags.0 & RenderFlags::ANNOT.0 != 0 {
        // SAFETY: page 有效。
        let count = unsafe { raw::FPDFPage_GetAnnotCount(page.raw_handle()) };
        for index in 0..count {
            // SAFETY: page 有效，index 在范围内；返回的注释句柄下面关掉。
            let annot = unsafe { raw::FPDFPage_GetAnnot(page.raw_handle(), index) };
            if annot.is_null() {
                continue;
            }
            let mut r = raw::FS_RECTF {
                left: 0.0,
                top: 0.0,
                right: 0.0,
                bottom: 0.0,
            };
            // SAFETY: annot 有效，r 是有效的输出位置。
            let ok = unsafe { raw::FPDFAnnot_GetRect(annot, &mut r) };
            // SAFETY: annot 是上面取的，只关一次。
            unsafe { raw::FPDFPage_CloseAnnot(annot) };
            if ok != 0 {
                out.extend(rows_of(Rect {
                    left: r.left,
                    bottom: r.bottom,
                    right: r.right,
                    top: r.top,
                }));
            }
        }
    }
    out
}

/// 分层渲染时只画页面上的哪些对象（拖动预览，方案 3.2）。对象用页内层级序号指代，0 在最下面。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LayerFilter<'a> {
    /// 去掉这些对象，其余照常画：拖动时的底图。
    Without(&'a [usize]),
    /// 只画这些对象：拖动时跟着鼠标走的那一层。背景通常给全透明（`0x0000_0000`）。
    Only(&'a [usize]),
}

/// 和 [`render_rect`] 一样取整页上的一块，但只画 `filter` 留下的对象。
///
/// 背景给全透明时，位图里是**没有预乘**的 BGRA：半透明的像素，颜色分量是对象本来的颜色，透明度单独在
/// 第四个字节里（`tests/layers.rs` 里有用例守着这一点）。
///
/// 用的是 PDFium 的公开接口，没有改分支：渲染前把不要的对象设成“不活动”（`FPDFPageObj_SetIsActive`），
/// 渲染完设回来。活动状态一变，PDFium 会给对象打上“已修改”的标记，这个标记记在页面句柄里的对象上：
///
/// - 页面句柄不重新生成内容流就关掉，什么也不会留下，文档没有变；
/// - 之后如果在**同一个页面句柄**上调 [`Page::generate_content`]，被隐藏过的对象所在的内容流会被重写，
///   即使这些对象并没有改过。不要这样用。
///
/// 所以页面一直开着的时候（[`crate::Document::keep_page`]），分层渲染要用 [`crate::Document::load_page`]
/// 另开一份句柄，画完关掉，别在一直开着的那一份上画。方案 3.2 设想的 `MAG_RenderPageFiltered`
/// （《接口协议》9.3）连这个标记也不会留下，能省掉另开的这一份，但要改 PDFium 分支。
///
/// 序号超出范围返回 [`Error::PageObject`]，这时什么也不画，对象的状态也不变。
pub fn render_rect_filtered(
    page: &Page<'_>,
    surface: PageSurface,
    rect: PixelRect,
    flags: RenderFlags,
    background: u32,
    filter: LayerFilter<'_>,
) -> Result<Bitmap> {
    let hidden = HiddenObjects::apply(page, filter)?;
    let bitmap = render_rect(page, surface, rect, flags, background);
    drop(hidden);
    bitmap
}

/// 暂时不参与渲染的对象：[`render_rect_filtered`] 用它，打印预览、条码检查、打印也用它跳过界面上隐藏的对象
///（这些地方用别的函数画页面，拿着这个值画就行）。析构时设回“活动”，中途出错也一样。
///
/// “已修改”的标记记在页面句柄里的对象上（见 [`render_rect_filtered`]），只在用完就关掉、不生成内容流的句柄上用
///（[`crate::Document::load_page`] 另开的那一份），别在一直开着的那一份上用。
#[derive(Debug)]
pub struct HiddenObjects<'page> {
    objects: Vec<raw::FPDF_PAGEOBJECT>,
    /// 句柄属于这一页，页面要比它们活得久
    _page: std::marker::PhantomData<&'page Page<'page>>,
}

impl<'page> HiddenObjects<'page> {
    /// 让 `filter` 不要的对象不参与渲染。序号超出范围返回 [`Error::PageObject`]，对象的状态不变。
    pub fn apply(page: &'page Page<'_>, filter: LayerFilter<'_>) -> Result<Self> {
        let count = page.object_count();
        let (listed, hide_listed) = match filter {
            LayerFilter::Without(indices) => (indices, true),
            LayerFilter::Only(indices) => (indices, false),
        };
        let mut is_listed = vec![false; count];
        for &index in listed {
            *is_listed.get_mut(index).ok_or(Error::PageObject)? = true;
        }
        let mut hidden = Self {
            objects: Vec::new(),
            _page: std::marker::PhantomData,
        };
        for (index, listed) in is_listed.into_iter().enumerate() {
            if listed != hide_listed {
                continue;
            }
            let Some(object) = page.object(index) else {
                continue;
            };
            let handle = object.raw_handle();
            let mut active: raw::FPDF_BOOL = 0;
            // SAFETY: handle 是这一页上有效的对象句柄；active 指向栈上的变量。
            let known = unsafe { raw::FPDFPageObj_GetIsActive(handle, &raw mut active) };
            // 本来就不活动的对象不归这里管，渲染完也不去动它
            if known == 0 || active == 0 {
                continue;
            }
            // SAFETY: 同上。失败时提前返回，已经隐藏的对象由 `hidden` 析构时恢复。
            if unsafe { raw::FPDFPageObj_SetIsActive(handle, 0) } == 0 {
                return Err(Error::PageObject);
            }
            hidden.objects.push(handle);
        }
        Ok(hidden)
    }
}

impl Drop for HiddenObjects<'_> {
    fn drop(&mut self) {
        for &handle in &self.objects {
            // SAFETY: 句柄在 `apply` 里取自仍然活着的页面，这期间没有对象被移除。
            unsafe { raw::FPDFPageObj_SetIsActive(handle, 1) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::strip_bottom;

    #[test]
    fn a_strip_stops_above_something_it_would_cut_in_two() {
        // 一条 100 行，什么都不挡
        assert_eq!(strip_bottom(0, 100, 1000, &[]), 100);
        assert_eq!(strip_bottom(950, 100, 1000, &[]), 1000);
        // 80..150 会被切开：停在 80；整个在这一条里的、刚好贴着边的不算
        let keep = [(80, 150), (10, 20), (30, 80)];
        assert_eq!(strip_bottom(0, 100, 1000, &keep), 80);
        // 停到 80 又切开了 60..90，再往上
        assert_eq!(strip_bottom(0, 100, 1000, &[(80, 150), (60, 90)]), 60);
        // 从这一条开头（或之前）就开始的，绕不开，照最大的高度切
        assert_eq!(strip_bottom(80, 100, 1000, &[(80, 300)]), 180);
        assert_eq!(strip_bottom(80, 100, 1000, &[(10, 300)]), 180);
    }
}
