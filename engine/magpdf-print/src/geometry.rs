//! 纸张坐标和打印设备坐标的换算、分条渲染要的像素网格计算，以及页面边框在像素网格上的几何。纯计算，哪个平台
//! 都能编译、能测。
//!
//! 打印机的设备上下文（`HDC`）的坐标原点是**可打印区域**的左上角，不是纸的左上角；而排版（[`crate::layout`]）
//! 用的是纸张坐标（原点在纸的左上角）。所以画到设备上之前，要把纸张坐标换成像素，再减掉驱动报的
//! `PHYSICALOFFSETX/Y`。预览和打印都走这里，两边的换算是同一份。

use crate::sheet::BORDER_GRAY;

/// 页面边框的灰度（0 黑 255 白）。
pub const FRAME_GRAY: u8 = (BORDER_GRAY * 255.0 + 0.5) as u8;

/// 像素网格上的一个矩形：左、上、右（不含）、下（不含）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelBox {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl PixelBox {
    pub const fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    pub const fn width(&self) -> i32 {
        self.right - self.left
    }

    pub const fn height(&self) -> i32 {
        self.bottom - self.top
    }

    /// 宽或高不是正数，里面没有像素。
    pub const fn is_empty(&self) -> bool {
        self.right <= self.left || self.bottom <= self.top
    }

    /// 两个矩形重叠的部分；不相交时是 `None`。
    pub fn intersect(&self, other: &Self) -> Option<Self> {
        let overlap = Self {
            left: self.left.max(other.left),
            top: self.top.max(other.top),
            right: self.right.min(other.right),
            bottom: self.bottom.min(other.bottom),
        };
        (!overlap.is_empty()).then_some(overlap)
    }

    /// 缩到 `1 / divisor` 的网格上：往外取整，保证盖住原来的每一个像素。
    pub fn to_grid(&self, divisor: i32) -> Self {
        let d = divisor.max(1);
        Self {
            left: self.left.div_euclid(d),
            top: self.top.div_euclid(d),
            right: -((-self.right).div_euclid(d)),
            bottom: -((-self.bottom).div_euclid(d)),
        }
    }

    /// 从 `1 / divisor` 的网格放回原来的网格：每个格子变成 `divisor × divisor` 个像素。
    pub fn from_grid(&self, divisor: i32) -> Self {
        let d = divisor.max(1);
        Self {
            left: self.left.saturating_mul(d),
            top: self.top.saturating_mul(d),
            right: self.right.saturating_mul(d),
            bottom: self.bottom.saturating_mul(d),
        }
    }

    /// 平移。
    pub fn translated(&self, dx: i32, dy: i32) -> Self {
        Self {
            left: self.left.saturating_add(dx),
            top: self.top.saturating_add(dy),
            right: self.right.saturating_add(dx),
            bottom: self.bottom.saturating_add(dy),
        }
    }
}

/// pt 换成像素，四舍五入；夹在 ±10 亿以内，免得离谱的输入在转整数时出问题。
fn pt_to_px(pt: f32, dpi: u32) -> i32 {
    let px = f64::from(pt) * f64::from(dpi) / 72.0;
    px.round().clamp(-1.0e9, 1.0e9) as i32
}

/// 一台打印机在一份驱动设置下的纸张和可打印区域（`GetDeviceCaps` 报的那几个数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeviceGeometry {
    /// 横、纵向每英寸的点数（`LOGPIXELSX/Y`）。
    pub dpi: [u32; 2],
    /// 整张纸的像素数（`PHYSICALWIDTH/HEIGHT`）。
    pub paper_px: [u32; 2],
    /// 可打印区域的左上角离纸张左上角的像素数（`PHYSICALOFFSETX/Y`），也是设备坐标原点在纸上的位置。
    pub origin_px: [i32; 2],
    /// 可打印区域的像素数（`HORZRES/VERTRES`）。
    pub printable_px: [u32; 2],
}

impl DeviceGeometry {
    /// 数值有一个不合理（分辨率、纸张或可打印区域是 0）就返回 `None`：驱动有时会报出这样的值。
    pub fn new(
        dpi: [u32; 2],
        paper_px: [u32; 2],
        origin_px: [i32; 2],
        printable_px: [u32; 2],
    ) -> Option<Self> {
        let sane = dpi.iter().all(|&v| v > 0)
            && paper_px.iter().all(|&v| v > 0)
            && printable_px.iter().all(|&v| v > 0);
        sane.then_some(Self {
            dpi,
            paper_px,
            origin_px,
            printable_px,
        })
    }

    fn px_to_pt(&self, px: f64, axis: usize) -> f32 {
        (px * 72.0 / f64::from(self.dpi[axis])) as f32
    }

    /// 纸张的宽、高（pt）。
    pub fn paper_pt(&self) -> [f32; 2] {
        [
            self.px_to_pt(f64::from(self.paper_px[0]), 0),
            self.px_to_pt(f64::from(self.paper_px[1]), 1),
        ]
    }

    /// 可打印区域：左、上、右、下（pt，纸张左上角为原点）。
    pub fn printable_pt(&self) -> [f32; 4] {
        let left = f64::from(self.origin_px[0]);
        let top = f64::from(self.origin_px[1]);
        [
            self.px_to_pt(left, 0),
            self.px_to_pt(top, 1),
            self.px_to_pt(left + f64::from(self.printable_px[0]), 0),
            self.px_to_pt(top + f64::from(self.printable_px[1]), 1),
        ]
    }

    /// 纸张上的一个矩形（左、上、右、下，pt）换成设备坐标：像素，原点在可打印区域的左上角。
    pub fn device_box(&self, rect_pt: [f32; 4]) -> PixelBox {
        let [left, top, right, bottom] = rect_pt;
        PixelBox {
            left: pt_to_px(left, self.dpi[0]) - self.origin_px[0],
            top: pt_to_px(top, self.dpi[1]) - self.origin_px[1],
            right: pt_to_px(right, self.dpi[0]) - self.origin_px[0],
            bottom: pt_to_px(bottom, self.dpi[1]) - self.origin_px[1],
        }
    }

    /// 可打印区域在设备坐标里的范围：从原点开始。
    pub fn device_clip(&self) -> PixelBox {
        PixelBox {
            left: 0,
            top: 0,
            right: i32::try_from(self.printable_px[0]).unwrap_or(i32::MAX),
            bottom: i32::try_from(self.printable_px[1]).unwrap_or(i32::MAX),
        }
    }

    /// 整张纸在“纸张像素”里的范围：原点在纸的左上角（预览按点阵画整张纸用）。
    pub fn paper_box(&self) -> PixelBox {
        PixelBox {
            left: 0,
            top: 0,
            right: i32::try_from(self.paper_px[0]).unwrap_or(i32::MAX),
            bottom: i32::try_from(self.paper_px[1]).unwrap_or(i32::MAX),
        }
    }

    /// 纸张上的一个矩形（pt）换成“纸张像素”：原点在纸的左上角，不减可打印区域的偏移。
    pub fn paper_pixel_box(&self, rect_pt: [f32; 4]) -> PixelBox {
        let [left, top, right, bottom] = rect_pt;
        PixelBox {
            left: pt_to_px(left, self.dpi[0]),
            top: pt_to_px(top, self.dpi[1]),
            right: pt_to_px(right, self.dpi[0]),
            bottom: pt_to_px(bottom, self.dpi[1]),
        }
    }
}

/// 位图方式（作为图像打印、标签模式、预览）一条的最大字节数。一页分成几条渲染，内存不随纸张和分辨率涨。
pub const MAX_STRIP_BYTES: usize = 32 * 1024 * 1024;

/// 一次最多渲染多少行：每行 `width_px` 个 BGRA 像素，一条不超过 [`MAX_STRIP_BYTES`]，至少一行。
pub fn strip_rows(width_px: i32) -> i32 {
    let row_bytes = usize::try_from(width_px.max(1))
        .unwrap_or(1)
        .saturating_mul(4);
    let rows = (MAX_STRIP_BYTES / row_bytes).max(1);
    i32::try_from(rows).unwrap_or(i32::MAX)
}

/// 把 `area` 从上到下切成每条最多 `rows` 行的条。
pub fn split_strips(area: PixelBox, rows: i32) -> Vec<PixelBox> {
    let rows = rows.max(1);
    let mut strips = Vec::new();
    let mut top = area.top;
    while top < area.bottom {
        let bottom = top.saturating_add(rows).min(area.bottom);
        strips.push(PixelBox {
            top,
            bottom,
            ..area
        });
        top = bottom;
    }
    strips
}

/// 作为图像打印的位图最高按这个分辨率渲染（dpi）：A4 彩色一页约 4960 × 7016 × 4 字节，已经是 140 MB 的
/// 假脱机数据，再高只会让后台处理程序和驱动吃不消，而 600 dpi 对文字和线条已经是印刷级。
pub const IMAGE_DPI_CAP: u32 = 600;

/// 位图要用设备分辨率的几分之一来渲染：最小的整数 `k`，使 `device_dpi / k` 不超过 `cap`。
/// 渲染好之后每个像素放大成 `k × k` 个设备点，网格和设备点对齐（不是整数倍的话每个点的位置都会糊）。
pub fn render_divisor(device_dpi: [u32; 2], cap: u32) -> u32 {
    let cap = cap.max(1);
    let highest = device_dpi[0].max(device_dpi[1]).max(1);
    highest.div_ceil(cap).max(1)
}

/// 宽 `width_pt` 的线在每 pt `px_per_pt` 个像素的网格上画几个像素：四舍五入，至少一个。
pub fn line_px(width_pt: f32, px_per_pt: f64) -> i32 {
    (f64::from(width_pt) * px_per_pt).round().clamp(1.0, 1.0e6) as i32
}

/// 矩形里面贴着上、下、左、右四条边的四个长条（给页面画边框，画在矩形内侧）：横的高 `thickness[1]`，竖的宽
/// `thickness[0]`。矩形比线还窄时长条就是整个矩形那么宽。矩形要非空。
pub fn frame_edges(rect: PixelBox, thickness: [i32; 2]) -> [PixelBox; 4] {
    let PixelBox {
        left,
        top,
        right,
        bottom,
    } = rect;
    let wide = thickness[0].clamp(1, rect.width().max(1));
    let high = thickness[1].clamp(1, rect.height().max(1));
    [
        PixelBox::new(left, top, right, top + high),
        PixelBox::new(left, bottom - high, right, bottom),
        PixelBox::new(left, top, left + wide, bottom),
        PixelBox::new(right - wide, top, right, bottom),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a4_600dpi() -> DeviceGeometry {
        // 600 dpi 的 A4：整张纸 4961 × 7016，四周各 50 像素的不可打印边。
        DeviceGeometry::new([600, 600], [4961, 7016], [50, 50], [4861, 6916]).unwrap()
    }

    #[test]
    fn paper_and_printable_area_are_converted_to_points() {
        let geometry = a4_600dpi();
        let [width, height] = geometry.paper_pt();
        assert!((width - 595.32).abs() < 0.01, "{width}");
        assert!((height - 841.92).abs() < 0.01, "{height}");
        let [left, top, right, bottom] = geometry.printable_pt();
        assert!((left - 6.0).abs() < 0.01);
        assert!((top - 6.0).abs() < 0.01);
        assert!((right - 589.32).abs() < 0.01, "{right}");
        assert!((bottom - 835.92).abs() < 0.01, "{bottom}");
    }

    #[test]
    fn device_origin_is_the_top_left_of_the_printable_area() {
        let geometry = a4_600dpi();
        // 纸张坐标 (6 pt, 6 pt) 正好是可打印区域的左上角，设备坐标是 (0, 0)。
        let top_left = geometry.device_box([6.0, 6.0, 72.0 + 6.0, 36.0 + 6.0]);
        assert_eq!(top_left, PixelBox::new(0, 0, 600, 300));
        // 纸张的左上角在可打印区域之外，设备坐标是负的。
        let whole_paper = geometry.device_box([0.0, 0.0, 595.2, 841.92]);
        assert_eq!(whole_paper, PixelBox::new(-50, -50, 4910, 6966));
    }

    #[test]
    fn paper_pixel_box_does_not_subtract_the_offset() {
        let geometry = a4_600dpi();
        assert_eq!(
            geometry.paper_pixel_box([6.0, 6.0, 72.0 + 6.0, 36.0 + 6.0]),
            PixelBox::new(50, 50, 650, 350)
        );
    }

    #[test]
    fn device_box_handles_different_horizontal_and_vertical_dpi() {
        let geometry = DeviceGeometry::new([300, 600], [2480, 7016], [0, 0], [2480, 7016]).unwrap();
        assert_eq!(
            geometry.device_box([0.0, 0.0, 72.0, 72.0]),
            PixelBox::new(0, 0, 300, 600)
        );
    }

    #[test]
    fn device_clip_and_paper_box_cover_the_expected_areas() {
        let geometry = a4_600dpi();
        assert_eq!(geometry.device_clip(), PixelBox::new(0, 0, 4861, 6916));
        assert_eq!(geometry.paper_box(), PixelBox::new(0, 0, 4961, 7016));
    }

    #[test]
    fn a_page_larger_than_the_printable_area_is_cut_to_it() {
        let geometry = a4_600dpi();
        let page = geometry.device_box([0.0, 0.0, 595.2, 841.92]);
        let visible = page.intersect(&geometry.device_clip()).unwrap();
        assert_eq!(visible, geometry.device_clip());
        assert!(
            PixelBox::new(-100, -100, -50, -50)
                .intersect(&geometry.device_clip())
                .is_none()
        );
    }

    #[test]
    fn geometry_with_zero_values_is_rejected() {
        assert!(DeviceGeometry::new([0, 600], [100, 100], [0, 0], [100, 100]).is_none());
        assert!(DeviceGeometry::new([600, 600], [0, 100], [0, 0], [100, 100]).is_none());
        assert!(DeviceGeometry::new([600, 600], [100, 100], [0, 0], [100, 0]).is_none());
    }

    #[test]
    fn grid_boxes_round_outward_and_scale_back() {
        let device = PixelBox::new(-3, 5, 11, 20);
        let grid = device.to_grid(4);
        assert_eq!(grid, PixelBox::new(-1, 1, 3, 5));
        let back = grid.from_grid(4);
        assert!(back.left <= device.left && back.top <= device.top);
        assert!(back.right >= device.right && back.bottom >= device.bottom);
        assert_eq!(device.to_grid(1), device);
    }

    #[test]
    fn strips_cover_the_area_without_gaps() {
        let area = PixelBox::new(10, 20, 110, 1020);
        let strips = split_strips(area, 300);
        assert_eq!(strips.len(), 4);
        assert_eq!(strips[0], PixelBox::new(10, 20, 110, 320));
        assert_eq!(strips[3], PixelBox::new(10, 920, 110, 1020));
        for pair in strips.windows(2) {
            assert_eq!(pair[0].bottom, pair[1].top);
        }
        assert!(split_strips(PixelBox::new(0, 0, 10, 0), 5).is_empty());
    }

    #[test]
    fn strip_size_is_bounded_by_memory() {
        // 600 dpi A4 一行 4861 个像素：一条的行数乘行宽不超过上限。
        let rows = strip_rows(4861);
        assert!(rows >= 1);
        assert!(rows as usize * 4861 * 4 <= MAX_STRIP_BYTES);
        assert!(rows > 1000);
        // 宽得离谱也至少一行。
        assert_eq!(strip_rows(i32::MAX), 1);
    }

    #[test]
    fn a_line_is_at_least_one_pixel_and_a_frame_stays_inside_its_rectangle() {
        // 0.25 pt：600 dpi 是 2 个点，203 dpi 不到一个点也画一个
        assert_eq!(line_px(0.25, 600.0 / 72.0), 2);
        assert_eq!(line_px(0.25, 203.0 / 72.0), 1);
        assert_eq!(line_px(0.25, 1200.0 / 72.0), 4);
        assert_eq!(line_px(0.25, 0.5), 1);
        let rect = PixelBox::new(10, 20, 110, 220);
        let edges = frame_edges(rect, [2, 3]);
        assert_eq!(
            edges,
            [
                PixelBox::new(10, 20, 110, 23),
                PixelBox::new(10, 217, 110, 220),
                PixelBox::new(10, 20, 12, 220),
                PixelBox::new(108, 20, 110, 220),
            ]
        );
        for edge in edges {
            assert_eq!(edge.intersect(&rect), Some(edge), "不出矩形");
        }
        for edge in frame_edges(PixelBox::new(0, 0, 1, 1), [5, 5]) {
            assert_eq!(edge, PixelBox::new(0, 0, 1, 1));
        }
    }

    #[test]
    fn render_divisor_keeps_the_resolution_under_the_cap() {
        assert_eq!(render_divisor([203, 203], 600), 1);
        assert_eq!(render_divisor([300, 300], 600), 1);
        assert_eq!(render_divisor([600, 600], 600), 1);
        assert_eq!(render_divisor([601, 601], 600), 2);
        assert_eq!(render_divisor([1200, 1200], 600), 2);
        assert_eq!(render_divisor([1440, 720], 600), 3);
        assert_eq!(render_divisor([2400, 2400], 600), 4);
    }
}
