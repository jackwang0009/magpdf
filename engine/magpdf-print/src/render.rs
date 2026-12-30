//! 用 PDFium 把一页画出来：预览位图、分条画到打印机上（要开 `pdfium` 特性）。
//!
//! 预览和打印走同一条路：[`crate::layout::layout`]（每张纸打印多页时是 [`crate::nup`]）排好版，[`crate::geometry`]
//! 换成像素，这里按像素画。
//! 位图方式（预览、作为图像打印、标签模式）都只渲染页面落在可见范围里的那一块，而且一次最多渲染
//! [`crate::geometry::MAX_STRIP_BYTES`] 那么大的一条，所以页面再大、打印机分辨率再高，内存也不会跟着涨。

use magpdf_ipc::messages::{PrintAnnotations, PrintColor};
use pdfium_sys::{Bitmap, Page, Placement, RenderFlags, Rotation, render_placed};

use crate::error::PrintError;
use crate::geometry::{
    DeviceGeometry, FRAME_GRAY, PixelBox, frame_edges, line_px, split_strips, strip_rows,
};
use crate::layout::Layout;
use crate::sheet::BORDER_WIDTH_PT;

/// 不透明的白色（`0xAARRGGBB`）：纸张的底色。
const WHITE: u32 = 0xFFFF_FFFF;

/// 预览图最宽多少像素。
pub const MAX_PREVIEW_WIDTH: u32 = 2000;

/// 预览图最多多少个像素（BGRA 共 32 MB）：纸张又窄又长（卷筒纸）时，按这个压低宽度。
const MAX_PREVIEW_PIXELS: u64 = 8_000_000;

/// 标签模式的预览按打印机的点阵画整张纸，点阵最多多少个像素；再大就退回直接画成预览大小。
const MAX_DOT_PIXELS: u64 = 12_000_000;

/// 怎么画：灰度、批注、标签模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RenderStyle {
    pub gray: bool,
    /// 连批注一起画。
    pub annotations: bool,
    /// 标签模式：关掉边缘平滑，条才和打印点对齐。
    pub label: bool,
}

impl RenderStyle {
    pub fn new(color: PrintColor, annotations: PrintAnnotations, label: bool) -> Self {
        Self {
            gray: color == PrintColor::Gray,
            annotations: annotations == PrintAnnotations::DocAndAnnots,
            label,
        }
    }

    /// PDFium 的渲染标志。总是按打印输出画（带 `FPDF_PRINTING`：批注没有“打印”标志的不画），预览和打印一样。
    /// 带了 `FPDF_PRINTING`，PDFium 照可选内容组的打印状态画：打印时关掉的图层（`/PrintState /OFF`，比如套打底图，
    /// 见 `magpdf-content` 的 `pdf::overlay`）不画。
    pub fn flags(self) -> RenderFlags {
        let mut flags = RenderFlags::PRINTING;
        if self.annotations {
            flags = flags.union(RenderFlags::ANNOT);
        }
        if self.gray {
            flags = flags.union(RenderFlags::GRAYSCALE);
        }
        if self.label {
            flags = flags
                .union(RenderFlags::NO_SMOOTH_TEXT)
                .union(RenderFlags::NO_SMOOTH_IMAGE)
                .union(RenderFlags::NO_SMOOTH_PATH);
        }
        flags
    }
}

/// 排版里“转 90°”对应 PDFium 的哪个旋转：逆时针，和驱动的“横向”一个方向。
pub fn rotation_of(layout: &Layout) -> Rotation {
    if layout.rotated {
        Rotation::CounterClockwise90
    } else {
        Rotation::None
    }
}

fn render_error() -> PrintError {
    PrintError::Other("渲染页面失败".to_owned())
}

/// 位图就地转成灰度（BT.601 的亮度，四舍五入），B、G、R 三个分量相等。
pub fn to_gray(bitmap: &mut Bitmap) {
    for pixel in bitmap.bgra_mut().as_chunks_mut::<4>().0 {
        let [b, g, r, _] = *pixel;
        let luma = (u32::from(b) * 114 + u32::from(g) * 587 + u32::from(r) * 299 + 500) / 1000;
        let luma = u8::try_from(luma).unwrap_or(u8::MAX);
        pixel[0] = luma;
        pixel[1] = luma;
        pixel[2] = luma;
    }
}

/// 分条渲染一页：页面在网格上的位置、要画出来的范围、网格比设备像素粗几倍。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StripPlan {
    /// 页面在设备像素里的矩形（排版换算出来的，可以伸出 `clip` 很远）。
    pub placement: PixelBox,
    /// 要画出来的范围（设备像素）：打印时是页面和可打印区域重叠的部分，预览是整张纸。
    pub clip: PixelBox,
    /// 渲染用的网格是设备像素的几分之一（`k`）：每个渲染像素对应 `k × k` 个设备点。标签模式是 1。
    pub divisor: u32,
    pub rotation: Rotation,
    pub style: RenderStyle,
}

/// 把 `plan.clip` 从上到下分成几条，每条渲染好交给 `sink`：位图（BGRA，已经按需要转了灰度）和它在设备像素
/// 里的目标矩形（网格不是 1 时，目标矩形是位图尺寸的 `k` 倍，由接收方拉伸）。页面以外的部分是白的。
pub fn render_strips(
    page: &Page<'_>,
    plan: &StripPlan,
    mut sink: impl FnMut(&Bitmap, PixelBox) -> Result<(), PrintError>,
) -> Result<(), PrintError> {
    let divisor = i32::try_from(plan.divisor.max(1)).unwrap_or(1);
    let grid_clip = plan.clip.to_grid(divisor);
    if grid_clip.is_empty() {
        return Ok(());
    }
    // 页面矩形也放到网格上：四舍五入，不是往外取整（页面大小要尽量保持）
    let round_div = |value: i32| (f64::from(value) / f64::from(divisor)).round() as i32;
    let page_box = PixelBox::new(
        round_div(plan.placement.left),
        round_div(plan.placement.top),
        round_div(plan.placement.right),
        round_div(plan.placement.bottom),
    );
    if page_box.is_empty() {
        return Ok(());
    }
    let flags = plan.style.flags();
    for strip in split_strips(grid_clip, strip_rows(grid_clip.width())) {
        let width = u32::try_from(strip.width()).map_err(|_| render_error())?;
        let height = u32::try_from(strip.height()).map_err(|_| render_error())?;
        let placement = Placement {
            x: page_box.left - strip.left,
            y: page_box.top - strip.top,
            width: page_box.width(),
            height: page_box.height(),
        };
        let mut bitmap = render_placed(page, width, height, placement, plan.rotation, flags, WHITE)
            .map_err(|_| render_error())?;
        if plan.style.gray {
            to_gray(&mut bitmap);
        }
        sink(&bitmap, strip.from_grid(divisor))?;
    }
    Ok(())
}

/// 预览图的像素尺寸：宽最多 [`MAX_PREVIEW_WIDTH`]，高按纸张比例；总像素不超过上限。
pub fn preview_size(paper_pt: [f32; 2], width: u32) -> (u32, u32) {
    let width = width.clamp(1, MAX_PREVIEW_WIDTH);
    let ratio = f64::from(paper_pt[1]) / f64::from(paper_pt[0]);
    let mut w = f64::from(width);
    let mut h = (w * ratio).round().max(1.0);
    if w * h > MAX_PREVIEW_PIXELS as f64 {
        let shrink = (MAX_PREVIEW_PIXELS as f64 / (w * h)).sqrt();
        w = (w * shrink).floor().max(1.0);
        h = (h * shrink).floor().max(1.0);
    }
    (w as u32, h as u32)
}

/// 预览要的东西：排好的版、纸张、打印机分辨率、怎么画、预览图的宽度。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PreviewPlan {
    /// 纸张的宽、高（pt）。
    pub paper_pt: [f32; 2],
    pub layout: Layout,
    /// 打印机横向、纵向每英寸的点数：标签模式按它的点阵画。
    pub dpi: [u32; 2],
    pub style: RenderStyle,
    /// 预览图的宽度（像素）。
    pub width: u32,
}

/// 渲染整张纸的预览：纸是白的，页面按排版放在上面，伸出纸张的部分不画。
///
/// 标签模式（并且点阵不太大）先按打印机的点阵、不做平滑画整张纸，再缩放到预览的大小，条的宽度就是打出来
/// 的样子：放大时每个点变成一块，缩小时取平均。别的模式直接画成预览的大小。
pub fn render_preview(page: &Page<'_>, plan: &PreviewPlan) -> Result<Bitmap, PrintError> {
    let (width, height) = preview_size(plan.paper_pt, plan.width);
    let rotation = rotation_of(&plan.layout);

    if plan.style.label
        && let Some(dots) = DeviceGeometry::new(
            plan.dpi,
            [
                dot_count(plan.paper_pt[0], plan.dpi[0]),
                dot_count(plan.paper_pt[1], plan.dpi[1]),
            ],
            [0, 0],
            [
                dot_count(plan.paper_pt[0], plan.dpi[0]),
                dot_count(plan.paper_pt[1], plan.dpi[1]),
            ],
        )
        && u64::from(dots.paper_px[0]) * u64::from(dots.paper_px[1]) <= MAX_DOT_PIXELS
    {
        let mut sheet = Bitmap::filled(dots.paper_px[0], dots.paper_px[1], [255, 255, 255, 255]);
        let stride = sheet.stride();
        let strips = StripPlan {
            placement: dots.paper_pixel_box(plan.layout.placement),
            clip: dots.paper_box(),
            divisor: 1,
            rotation,
            style: plan.style,
        };
        render_strips(page, &strips, |strip, dest| {
            let row_bytes = strip.width() as usize * 4;
            let first = usize::try_from(dest.top).unwrap_or(0);
            let left = usize::try_from(dest.left).unwrap_or(0) * 4;
            for (offset, row) in (0..strip.height()).map(|y| strip.row(y)).enumerate() {
                let start = (first + offset) * stride + left;
                if let Some(target) = sheet.bgra_mut().get_mut(start..start + row_bytes) {
                    target.copy_from_slice(&row[..row_bytes]);
                }
            }
            Ok(())
        })?;
        return Ok(resample(&sheet, width, height));
    }

    let scale_x = f64::from(width) / f64::from(plan.paper_pt[0]);
    let scale_y = f64::from(height) / f64::from(plan.paper_pt[1]);
    let to_px =
        |value: f32, scale: f64| (f64::from(value) * scale).round().clamp(-1.0e9, 1.0e9) as i32;
    let [left, top, right, bottom] = plan.layout.placement;
    let (x0, y0) = (to_px(left, scale_x), to_px(top, scale_y));
    let (x1, y1) = (to_px(right, scale_x), to_px(bottom, scale_y));
    let placement = Placement {
        x: x0,
        y: y0,
        width: (x1 - x0).max(1),
        height: (y1 - y0).max(1),
    };
    let mut bitmap = render_placed(
        page,
        width,
        height,
        placement,
        rotation,
        plan.style.flags(),
        WHITE,
    )
    .map_err(|_| render_error())?;
    if plan.style.gray {
        to_gray(&mut bitmap);
    }
    Ok(bitmap)
}

/// 每张纸打印多页时的预览底图：一张白纸，像素尺寸和单页预览一样（[`preview_size`]）。页面用
/// [`draw_on_preview`] 一页一页画上去，边框最后用 [`frame_preview`] 画。
pub fn blank_preview(paper_pt: [f32; 2], width: u32) -> Bitmap {
    let (width, height) = preview_size(paper_pt, width);
    Bitmap::filled(width, height, [255, 255, 255, 255])
}

/// 纸上的一个矩形（pt）在预览图 `sheet` 上占的像素：四舍五入，和 [`render_preview`] 一样；宽、高至少一个像素。
fn preview_box(sheet: &Bitmap, paper_pt: [f32; 2], rect: [f32; 4]) -> PixelBox {
    let scale_x = f64::from(sheet.width()) / f64::from(paper_pt[0]);
    let scale_y = f64::from(sheet.height()) / f64::from(paper_pt[1]);
    let to_px =
        |value: f32, scale: f64| (f64::from(value) * scale).round().clamp(-1.0e9, 1.0e9) as i32;
    let [left, top, right, bottom] = rect;
    let (x0, y0) = (to_px(left, scale_x), to_px(top, scale_y));
    let (x1, y1) = (to_px(right, scale_x), to_px(bottom, scale_y));
    PixelBox::new(x0, y0, x1.max(x0 + 1), y1.max(y0 + 1))
}

/// 整张位图的像素范围。
fn whole_of(bitmap: &Bitmap) -> PixelBox {
    let side = |value: u32| i32::try_from(value).unwrap_or(i32::MAX);
    PixelBox::new(0, 0, side(bitmap.width()), side(bitmap.height()))
}

/// 把一页照排版画到预览图上（每张纸打印多页时）：只改页面矩形落在纸上的那一块，别处（别的格子）不动。先画进这么
/// 大的一张小位图再拷进来——`render_placed` 每次都先铺白，直接往整张上画会把已经画好的页盖掉。
pub fn draw_on_preview(
    page: &Page<'_>,
    sheet: &mut Bitmap,
    paper_pt: [f32; 2],
    layout: &Layout,
    style: RenderStyle,
) -> Result<(), PrintError> {
    let placed = preview_box(sheet, paper_pt, layout.placement);
    let Some(visible) = placed.intersect(&whole_of(sheet)) else {
        return Ok(());
    };
    let width = u32::try_from(visible.width()).map_err(|_| render_error())?;
    let height = u32::try_from(visible.height()).map_err(|_| render_error())?;
    let placement = Placement {
        x: placed.left - visible.left,
        y: placed.top - visible.top,
        width: placed.width(),
        height: placed.height(),
    };
    let mut bitmap = render_placed(
        page,
        width,
        height,
        placement,
        rotation_of(layout),
        style.flags(),
        WHITE,
    )
    .map_err(|_| render_error())?;
    if style.gray {
        to_gray(&mut bitmap);
    }
    paste(sheet, &bitmap, visible.left, visible.top);
    Ok(())
}

/// 把 `source` 整块拷进 `target` 从 `(left, top)` 起的地方；`source` 要整个落在 `target` 里面。
fn paste(target: &mut Bitmap, source: &Bitmap, left: i32, top: i32) {
    let stride = target.stride();
    let left = usize::try_from(left).unwrap_or(0) * 4;
    let top = usize::try_from(top).unwrap_or(0);
    let row_bytes = source.width() as usize * 4;
    for y in 0..source.height() {
        let start = (top + y as usize) * stride + left;
        if let Some(row) = target.bgra_mut().get_mut(start..start + row_bytes) {
            row.copy_from_slice(source.row(y));
        }
    }
}

/// 给预览图上的一页画边框，和打印一样：0.25 pt、50% 灰、至少一个像素，画在页面落在纸上的矩形内侧。
pub fn frame_preview(sheet: &mut Bitmap, paper_pt: [f32; 2], placement: [f32; 4]) {
    let placed = preview_box(sheet, paper_pt, placement);
    let thickness = [
        line_px(
            BORDER_WIDTH_PT,
            f64::from(sheet.width()) / f64::from(paper_pt[0]),
        ),
        line_px(
            BORDER_WIDTH_PT,
            f64::from(sheet.height()) / f64::from(paper_pt[1]),
        ),
    ];
    let whole = whole_of(sheet);
    for edge in frame_edges(placed, thickness) {
        let Some(edge) = edge.intersect(&whole) else {
            continue;
        };
        for y in edge.top..edge.bottom {
            for x in edge.left..edge.right {
                let (Ok(x), Ok(y)) = (u32::try_from(x), u32::try_from(y)) else {
                    continue;
                };
                sheet.put_pixel(x, y, [FRAME_GRAY, FRAME_GRAY, FRAME_GRAY, 255]);
            }
        }
    }
}

/// 检查内容时最多渲染多少个像素：只要看有没有东西，大致画出来就行。
const MAX_CHECK_PIXELS: u64 = 6_000_000;

/// 检查内容的清晰度：每 pt 几个像素（144 dpi）。页面很大时按上面的像素上限降下来。
const CHECK_PIXELS_PER_PT: f64 = 2.0;

/// 位图的一边最长多少像素。
const MAX_CHECK_SIDE: f64 = 16_384.0;

/// 亮度（`b * 114 + g * 587 + r * 299`，放大了 1000 倍）低于这个值的像素算有内容：白纸上抗锯齿留下的一点点
/// 灰不算，亮度 250 以下才算。
const CONTENT_LUMA_BELOW: u32 = 250 * 1000;

/// 页面上有没有看得见的内容落在可打印区域外面，打不出来：纸张里的不可打印边，或者页面伸出纸张的那部分。
///
/// 物理打印机的可打印区域总比纸小，按页面的矩形算的话 A4 的页打到 A4 纸上总是“被裁掉”，其实页边是空白。
/// 所以要渲染页面看那里有没有不是白色的像素。页面的矩形完全在可打印区域里（[`Layout::page_outside`] 为假）
/// 就不用渲染；否则把整个页面矩形按 144 dpi（太大时降下来）画成一块位图，扫描可打印区域之外的像素，亮度低于
/// 250 的算有内容。伸出纸张的部分预览图里没有画，在这里一起检查。
pub fn content_outside_printable(
    page: &Page<'_>,
    layout: &Layout,
    printable_pt: [f32; 4],
    style: RenderStyle,
) -> Result<bool, PrintError> {
    if !layout.page_outside {
        return Ok(false);
    }
    let [left, top, right, bottom] = layout.placement.map(f64::from);
    let (width, height) = (right - left, bottom - top);
    if !(width > 0.0 && height > 0.0) {
        return Ok(false);
    }
    let mut scale = CHECK_PIXELS_PER_PT;
    if width * height * scale * scale > MAX_CHECK_PIXELS as f64 {
        scale = (MAX_CHECK_PIXELS as f64 / (width * height)).sqrt();
    }
    scale = scale
        .min(MAX_CHECK_SIDE / width)
        .min(MAX_CHECK_SIDE / height);
    let bitmap_width = (width * scale).ceil().max(1.0) as u32;
    let bitmap_height = (height * scale).ceil().max(1.0) as u32;
    // 检查用的渲染要平滑：不平滑时细线可能一条像素也落不上；灰度和标签模式的区别和有没有内容无关
    let flags = RenderStyle {
        gray: false,
        label: false,
        ..style
    }
    .flags();
    let placement = Placement {
        x: 0,
        y: 0,
        width: i32::try_from(bitmap_width).map_err(|_| render_error())?,
        height: i32::try_from(bitmap_height).map_err(|_| render_error())?,
    };
    let bitmap = render_placed(
        page,
        bitmap_width,
        bitmap_height,
        placement,
        rotation_of(layout),
        flags,
        WHITE,
    )
    .map_err(|_| render_error())?;

    // 可打印区域在这块位图里的范围（只算页面矩形里的那部分），四边各放宽一个像素：边界上抗锯齿的那一点灰
    // 不算内容（0.5 pt 的出入，和排版里“出界”的容差一个量级）。
    let [print_left, print_top, print_right, print_bottom] = printable_pt.map(f64::from);
    let low = |value: f64, origin: f64, max: u32| -> u32 {
        (((value - origin) * scale - 1.0).floor().max(0.0) as u32).min(max)
    };
    let high = |value: f64, origin: f64, max: u32| -> u32 {
        (((value - origin) * scale + 1.0).ceil().max(0.0) as u32).min(max)
    };
    let inside_x = low(print_left, left, bitmap_width)..high(print_right, left, bitmap_width);
    let inside_y = low(print_top, top, bitmap_height)..high(print_bottom, top, bitmap_height);
    let has_content = |row: &[u8]| {
        row.as_chunks::<4>().0.iter().any(|pixel| {
            u32::from(pixel[0]) * 114 + u32::from(pixel[1]) * 587 + u32::from(pixel[2]) * 299
                < CONTENT_LUMA_BELOW
        })
    };
    for y in 0..bitmap_height {
        let row = bitmap.row(y);
        if inside_y.contains(&y) {
            // 可打印区域所在的行：只看它左右两边
            let (start, end) = (inside_x.start as usize * 4, inside_x.end as usize * 4);
            if has_content(&row[..start]) || has_content(&row[end.min(row.len())..]) {
                return Ok(true);
            }
        } else if has_content(row) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 纸张的一边有多少个点（至少 1）。
fn dot_count(pt: f32, dpi: u32) -> u32 {
    (f64::from(pt) * f64::from(dpi) / 72.0)
        .round()
        .clamp(1.0, 1.0e6) as u32
}

/// 缩放位图：放大时就近取点（每个点变成一块），缩小时取区域平均。
pub fn resample(source: &Bitmap, width: u32, height: u32) -> Bitmap {
    if source.width() == width && source.height() == height {
        return source.clone();
    }
    let ranges = |out_len: u32, src_len: u32| -> Vec<(usize, usize)> {
        let (out_len, src_len) = (u64::from(out_len), u64::from(src_len));
        (0..out_len)
            .map(|i| {
                if out_len >= src_len {
                    let at = ((2 * i + 1) * src_len / (2 * out_len)).min(src_len - 1);
                    (at as usize, at as usize + 1)
                } else {
                    let start = i * src_len / out_len;
                    let end = ((i + 1) * src_len)
                        .div_ceil(out_len)
                        .max(start + 1)
                        .min(src_len);
                    (start as usize, end as usize)
                }
            })
            .collect()
    };
    let columns = ranges(width, source.width());
    let rows = ranges(height, source.height());
    let mut out = Vec::with_capacity(width as usize * height as usize * 4);
    for &(y0, y1) in &rows {
        for &(x0, x1) in &columns {
            let mut sum = [0u32; 4];
            let mut count = 0u32;
            for y in y0..y1 {
                let row = source.row(y as u32);
                for pixel in row[x0 * 4..x1 * 4].as_chunks::<4>().0 {
                    for (total, value) in sum.iter_mut().zip(pixel) {
                        *total += u32::from(*value);
                    }
                    count += 1;
                }
            }
            let count = count.max(1);
            for total in sum {
                out.push(u8::try_from((total + count / 2) / count).unwrap_or(u8::MAX));
            }
        }
    }
    Bitmap::from_bgra(width, height, width as usize * 4, out)
        .unwrap_or_else(|| Bitmap::filled(width, height, [255, 255, 255, 255]))
}

#[cfg(windows)]
pub use job::{PrintRun, Sent, print_document};

#[cfg(windows)]
mod job {
    use std::path::Path;

    use magpdf_ipc::messages::{PerSheet, PrintScale};
    use pdfium_sys::{Document, HiddenObjects, LayerFilter};

    use super::{PixelBox, StripPlan, render_strips, rotation_of};
    use crate::error::PrintError;
    use crate::geometry::{DeviceGeometry, IMAGE_DPI_CAP, render_divisor};
    use crate::layout::{LayoutInput, layout};
    use crate::nup::{NupSheet, nup_place, nup_sheet};
    use crate::render::RenderStyle;
    use crate::sides::side_order;
    use crate::win::{DevMode, PrintDc};

    /// 一次打印要的全部东西。
    #[derive(Debug, Clone)]
    pub struct PrintRun<'a> {
        pub printer: &'a str,
        /// 已经校验过、纸张双面彩色都设好了的驱动设置（份数和逐份：驱动负责的写在里面，见 `copies`）。
        pub devmode: &'a DevMode,
        /// 打印队列里显示的任务名。
        pub title: &'a str,
        /// 打印到文件的打印机要写的文件；别的打印机必须是 `None`（给了会把输出改到文件里）。
        pub output: Option<&'a Path>,
        /// 一页一张时的缩放；每张纸打印多页时不看它（每页缩放到格子里）。
        pub scale: PrintScale,
        pub offset_mm: [f32; 2],
        /// 每张纸打印多页（见 [`crate::nup`]）；`None` 是一页一张。
        pub per_sheet: Option<PerSheet>,
        pub style: RenderStyle,
        /// 作为图像打印：先渲染成位图再送。标签模式（`style.label`）也走位图。
        pub as_image: bool,
        /// 有值时一律作为图像打印（标签模式也一样），位图最高按这个分辨率渲染（只许低质量打印的文档）。
        pub max_dpi: Option<u32>,
        /// 这里自己重复送几份（驱动负责的份数不算在里面），至少 1。
        pub copies: u32,
        /// 自己重复送份数时：逐份是整份整份重复，不逐份是每一面连着重复。
        pub collate: bool,
        /// 打在纸的两面（驱动设置里开了双面）：自己重复送份数时，逐份的每一份从新的一张纸开始，不逐份按一张纸的
        /// 正反两面成对重复（见 [`crate::sides`]）。
        pub duplex: bool,
        /// 每一页不打的对象（界面上隐藏着的，页内层级序号，见 `page.extract` 的返回值），和要打的页一一对应；
        /// 空的就是都打。
        pub hidden: &'a [Vec<u32>],
    }

    /// 送完的一次打印。
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Sent {
        /// 送了几页（一遍；重复的份数不算）。
        pub pages: u32,
        /// 在系统打印队列里的任务编号（`StartDoc` 的返回值）。
        pub spool_job: u32,
    }

    fn read_failed(index: usize) -> PrintError {
        PrintError::Other(format!("读取第 {} 页失败", index + 1))
    }

    /// [`PrintRun::hidden`] 和要打的页对得上：一页一项，序号都在这一页的对象个数以内。开打之前就查，对不上整个
    /// 任务不做：不能悄悄把该藏起来的打出去。
    fn check_hidden(
        doc: &Document<'_>,
        page_count: usize,
        hidden: &[Vec<u32>],
    ) -> Result<(), PrintError> {
        if !hidden.is_empty() && hidden.len() != page_count {
            return Err(PrintError::Other(format!(
                "要跳过的隐藏对象和要打的页对不上：要打 {page_count} 页，隐藏对象给了 {} 页",
                hidden.len()
            )));
        }
        for (index, skip) in hidden.iter().enumerate() {
            let Some(&highest) = skip.iter().max() else {
                continue;
            };
            let count = doc
                .page(index)
                .map_err(|_| read_failed(index))?
                .object_count();
            if highest as usize >= count {
                return Err(PrintError::Other(format!(
                    "第 {} 页要跳过的隐藏对象对不上：这一页只有 {count} 个对象",
                    index + 1
                )));
            }
        }
        Ok(())
    }

    /// 一次打印里每一面都一样的东西。
    struct Press {
        geometry: DeviceGeometry,
        /// 纸张的宽、高和可打印区域（pt）。
        paper: [f32; 2],
        printable: [f32; 4],
        /// 作为图像打印：渲染成位图再送。
        bitmap_mode: bool,
        /// 位图按设备分辨率的几分之一渲染。
        divisor: u32,
        /// 每张纸打印多页时纸怎么分；一页一张是 `None`。
        nup: Option<NupSheet>,
    }

    /// 把第 `index` 页画到当前这一面上（每张纸打印多页时放在第 `slot` 格），返回页面在设备上占的矩形（画边框用）。
    fn draw_page(
        dc: &PrintDc,
        doc: &Document<'_>,
        run: &PrintRun<'_>,
        press: &Press,
        index: usize,
        slot: u32,
    ) -> Result<PixelBox, PrintError> {
        // 每次另开一份页面句柄：让隐藏对象不参与渲染会在句柄里的对象上留下“已修改”的标记，画完这页就关掉
        let page = doc.load_page(index).map_err(|_| read_failed(index))?;
        let skip: Vec<usize> = run
            .hidden
            .get(index)
            .into_iter()
            .flatten()
            .map(|&z| z as usize)
            .collect();
        // 矢量、作为图像、标签模式画的都是这一份页面
        let _hidden = HiddenObjects::apply(&page, LayerFilter::Without(&skip))
            .map_err(|_| PrintError::Other(format!("第 {} 页的隐藏对象没能跳过", index + 1)))?;
        let size = [page.width(), page.height()];
        let placed = match &press.nup {
            Some(nup) => nup_place(nup, slot, size, press.printable, run.offset_mm),
            None => layout(&LayoutInput {
                page: size,
                paper: press.paper,
                printable: press.printable,
                scale: run.scale,
                offset_mm: run.offset_mm,
            }),
        }
        .map_err(|error| PrintError::Other(format!("第 {} 页没法排版：{error}", index + 1)))?;
        let placement = press.geometry.device_box(placed.placement);
        let rotation = rotation_of(&placed);

        if press.bitmap_mode {
            // 只画页面和可打印区域重叠的那一块，页面以外是白纸，不用送
            if let Some(clip) = placement.intersect(&press.geometry.device_clip()) {
                let strips = StripPlan {
                    placement,
                    clip,
                    divisor: press.divisor,
                    rotation,
                    style: run.style,
                };
                render_strips(&page, &strips, |bitmap, dest: PixelBox| {
                    dc.blit_bgra(
                        bitmap.bgra(),
                        bitmap.width(),
                        bitmap.height(),
                        bitmap.stride(),
                        dest,
                    )
                })?;
            }
        } else {
            dc.render_page(&page, placement, rotation, run.style.flags())?;
        }
        Ok(placement)
    }

    /// 把 `doc` 的前 `page_count` 页按顺序送进打印队列，返回送了几页（不算重复的份数）和队列里的任务编号。
    /// 每张纸打印多页时按打印的先后每几页排在一面上（见 [`crate::nup`]），纸怎么分照第一页定。`progress(done, total)`
    /// 每送完一面调一次，`total` 是要送的总面数（含自己重复的份数和双面时补的空白面）。
    ///
    /// 任何一步出错都会丢掉整个任务（设备上下文析构时 `AbortDoc`），不会留下打了一半的任务。
    pub fn print_document(
        doc: &Document<'_>,
        page_count: usize,
        run: &PrintRun<'_>,
        mut progress: impl FnMut(u32, u32),
    ) -> Result<Sent, PrintError> {
        if page_count == 0 {
            return Err(PrintError::Other("没有要打印的页面".to_owned()));
        }
        check_hidden(doc, page_count, run.hidden)?;
        let copies = run.copies.max(1) as usize;
        let mut dc = PrintDc::create(run.printer, run.devmode)?;
        let geometry = dc.geometry();
        let paper = geometry.paper_pt();
        let printable = geometry.printable_pt();
        // 纸太小这类问题在开始任务之前就说
        let nup = match run.per_sheet {
            Some(per_sheet) => {
                let first = doc.load_page(0).map_err(|_| read_failed(0))?;
                let size = [first.width(), first.height()];
                let sheet = nup_sheet(paper, printable, per_sheet, size)
                    .map_err(|error| PrintError::Other(format!("没法排版：{error}")))?;
                Some(sheet)
            }
            None => None,
        };
        let per_side = nup.as_ref().map_or(1, |sheet| sheet.cells.len().max(1));
        let press = Press {
            geometry,
            paper,
            printable,
            bitmap_mode: run.as_image || run.style.label || run.max_dpi.is_some(),
            divisor: match run.max_dpi {
                Some(cap) => render_divisor(geometry.dpi, cap.min(IMAGE_DPI_CAP)),
                None if run.style.label => 1,
                None => render_divisor(geometry.dpi, IMAGE_DPI_CAP),
            },
            nup,
        };
        let borders = run.per_sheet.is_some_and(|per_sheet| per_sheet.borders);

        let spool_job = dc.start_doc(run.title, run.output)?;
        let order = side_order(
            page_count.div_ceil(per_side),
            copies,
            run.collate,
            run.duplex,
        );
        let total = u32::try_from(order.len()).unwrap_or(u32::MAX);
        for (sent, side) in order.into_iter().enumerate() {
            dc.start_page()?;
            // `None` 是双面时为了让下一份从新的一张纸开始补的空白面
            if let Some(side) = side {
                let first = side * per_side;
                let count = page_count.min(first + per_side) - first;
                // 一面上的页按格子从上到下、从左到右画（见 `NupSheet::draw_order`），单页就是第 0 格
                let slots = press
                    .nup
                    .as_ref()
                    .map_or_else(|| vec![0], |nup| nup.draw_order(count));
                let mut drawn = Vec::with_capacity(count);
                for slot in slots {
                    drawn.push(draw_page(
                        &dc,
                        doc,
                        run,
                        &press,
                        first + slot as usize,
                        slot,
                    )?);
                }
                // 边框等这一面的页都画完了再画：分条送的位图是不透明的白底，先画的框会被盖掉
                if borders {
                    for rect in drawn {
                        dc.frame(rect)?;
                    }
                }
            }
            dc.end_page()?;
            progress(u32::try_from(sent + 1).unwrap_or(u32::MAX), total);
        }
        dc.end_doc()?;
        Ok(Sent {
            pages: u32::try_from(page_count).unwrap_or(u32::MAX),
            spool_job,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gray_conversion_makes_the_three_channels_equal() {
        let mut bitmap = Bitmap::filled(2, 1, [0, 0, 255, 255]);
        // 第二个像素换成绿色
        bitmap.put_pixel(1, 0, [0, 255, 0, 255]);
        to_gray(&mut bitmap);
        let red = bitmap.pixel(0, 0);
        let green = bitmap.pixel(1, 0);
        assert_eq!(red[0], red[1]);
        assert_eq!(red[1], red[2]);
        assert_eq!(green[0], green[1]);
        assert_eq!(green[1], green[2]);
        // 亮度：红 0.299，绿 0.587
        assert_eq!(red[0], 76);
        assert_eq!(green[0], 150);
        assert_eq!(red[3], 255);
    }

    #[test]
    fn white_and_black_stay_the_same_in_gray() {
        let mut bitmap = Bitmap::filled(2, 1, [255, 255, 255, 255]);
        bitmap.put_pixel(1, 0, [0, 0, 0, 255]);
        to_gray(&mut bitmap);
        assert_eq!(bitmap.pixel(0, 0), [255, 255, 255, 255]);
        assert_eq!(bitmap.pixel(1, 0), [0, 0, 0, 255]);
    }

    #[test]
    fn style_flags_follow_the_settings() {
        let plain = RenderStyle::new(PrintColor::Color, PrintAnnotations::DocOnly, false).flags();
        assert_eq!(plain, RenderFlags::PRINTING);

        let annots = RenderStyle::new(PrintColor::Color, PrintAnnotations::DocAndAnnots, false);
        assert_eq!(
            annots.flags(),
            RenderFlags::PRINTING.union(RenderFlags::ANNOT)
        );

        let gray = RenderStyle::new(PrintColor::Gray, PrintAnnotations::DocOnly, false).flags();
        assert_eq!(gray, RenderFlags::PRINTING.union(RenderFlags::GRAYSCALE));

        let label = RenderStyle::new(PrintColor::Color, PrintAnnotations::DocOnly, true).flags();
        let expected = RenderFlags::PRINTING
            .union(RenderFlags::NO_SMOOTH_TEXT)
            .union(RenderFlags::NO_SMOOTH_IMAGE)
            .union(RenderFlags::NO_SMOOTH_PATH);
        assert_eq!(label, expected);
    }

    #[test]
    fn preview_size_follows_the_paper_ratio_and_caps_the_width() {
        assert_eq!(preview_size([595.0, 842.0], 1000), (1000, 1415));
        assert_eq!(preview_size([100.0, 100.0], 5000), (2000, 2000));
        assert_eq!(preview_size([100.0, 100.0], 0), (1, 1));
    }

    #[test]
    fn preview_size_limits_the_total_pixels_for_very_long_paper() {
        let (width, height) = preview_size([58.0, 2000.0], 2000);
        assert!(u64::from(width) * u64::from(height) <= MAX_PREVIEW_PIXELS);
        assert!(width >= 1 && height >= 1);
        // 比例不变
        let ratio = f64::from(height) / f64::from(width);
        assert!((ratio - 2000.0 / 58.0).abs() < 0.5, "{ratio}");
    }

    #[test]
    fn resample_enlarges_with_nearest_neighbour() {
        let mut source = Bitmap::filled(2, 1, [255, 255, 255, 255]);
        source.put_pixel(1, 0, [0, 0, 0, 255]);
        let out = resample(&source, 4, 2);
        assert_eq!(out.width(), 4);
        assert_eq!(out.height(), 2);
        for y in 0..2 {
            assert_eq!(out.pixel(0, y), [255, 255, 255, 255]);
            assert_eq!(out.pixel(1, y), [255, 255, 255, 255]);
            assert_eq!(out.pixel(2, y), [0, 0, 0, 255]);
            assert_eq!(out.pixel(3, y), [0, 0, 0, 255]);
        }
    }

    #[test]
    fn resample_shrinks_by_averaging() {
        let mut source = Bitmap::filled(4, 1, [255, 255, 255, 255]);
        source.put_pixel(2, 0, [0, 0, 0, 255]);
        source.put_pixel(3, 0, [0, 0, 0, 255]);
        let out = resample(&source, 2, 1);
        assert_eq!(out.pixel(0, 0), [255, 255, 255, 255]);
        assert_eq!(out.pixel(1, 0), [0, 0, 0, 255]);
        let out = resample(&source, 1, 1);
        assert_eq!(out.pixel(0, 0), [128, 128, 128, 255]);
    }

    #[test]
    fn resample_with_the_same_size_is_a_copy() {
        let source = Bitmap::filled(3, 3, [10, 20, 30, 255]);
        assert_eq!(resample(&source, 3, 3), source);
    }
}
