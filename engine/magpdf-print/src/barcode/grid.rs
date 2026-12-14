//! 条码检查两遍渲染的像素网格和坐标换算（纯计算，哪个平台都能编译、能测）。
//!
//! - 原页面那一遍（[`PagePlan`]、[`PageMap`]）：只渲染页面本身，显示的方向，整页，分辨率按页面大小定
//!   （[`page_dpi`]：600 dpi 起步，页面小的时候提高，最高 2400 dpi），总像素超过 [`MAX_PIXELS`] 时降下来；
//!   位图上的位置按排版（位置、缩放、转没转 90°）换成纸张坐标。
//! - 打印这一遍（[`SheetPlan`]）：整张纸按打印机的点阵（标签模式）或封顶 600 dpi 的网格
//!   （[`crate::geometry::render_divisor`]，和 `print_document` 一样）渲染，位图的原点在“设备格子”的某个位置，
//!   换成纸张坐标要把这个位置、网格倍数、打印机分辨率都算进去。

use crate::geometry::{DeviceGeometry, IMAGE_DPI_CAP, render_divisor};
use crate::layout::Layout;

/// 原页面那一遍的分辨率下限（dpi）：A4 这样大小的页面就按它渲染（约 3500 万个像素）。
pub const MIN_PAGE_DPI: f64 = 600.0;

/// 原页面那一遍的分辨率上限（dpi）。
pub const MAX_PAGE_DPI: f64 = 2400.0;

/// 页面比较小的时候，把原页面那一遍的分辨率提高，提到这一遍的总像素约有这么多为止（1600 万，一字节一个，16 MB）。
///
/// 为什么：页面小，多半是缩小过的标签（按网格拆分是把大页上的一格缩到标签尺寸），条码的模块已经很细，只有
/// 0.05–0.1 mm。600 dpi 下这样的模块只有 1–2 个像素，ZXing 找不找得到要看采样的相位：同样的内容挪一个小数位置，
/// 有的找得到、有的找不到，界面就会说“没有找到条码”。小页面的像素不多，分辨率提到 2400 dpi，模块有 4–9 个像素，
/// 稳稳找得到。页面大的（A4 以上），条码一般没缩过，600 dpi 够用，再提像素就超过 [`MAX_PIXELS`] 了。
pub const TARGET_PAGE_PIXELS: f64 = 16_000_000.0;

/// 一遍渲染出的亮度图最多多少个像素（4000 万，一字节一个，不超过 40 MB）。
pub const MAX_PIXELS: u64 = 40_000_000;

/// 位图一边最长多少像素：ZXing 的游程用 16 位存，宽、高不能超过 65535，留一点余量。
pub const MAX_SIDE_PX: f64 = 65_000.0;

/// 打印这一遍的网格换算到页面上之后，分辨率不低于原页面那一遍的这个比例，两遍看到的是一样的东西，可以省掉第二遍。
pub const SAME_RESOLUTION_RATIO: f64 = 0.95;

/// 1 英寸合多少 mm。
const MM_PER_INCH: f64 = 25.4;

/// 原页面那一遍怎么渲染：位图的宽、高（像素）和每 pt 几个像素。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PagePlan {
    pub width: u32,
    pub height: u32,
    /// 横向、纵向每 pt 的像素数（位图尺寸取整之后的实际值，所以两个方向略有差别）。
    pub px_per_pt: [f64; 2],
}

/// 原页面那一遍用多少 dpi：`sqrt(TARGET_PAGE_PIXELS / 页面面积（平方英寸）)`，夹在 [`MIN_PAGE_DPI`]（600）和
/// [`MAX_PAGE_DPI`]（2400）之间。A4 是 600（算出来 407，不到下限），4 × 6 英寸约 816，100 × 100 mm 约 1016，
/// 30 × 30 mm 和更小的都是 2400。还没有算 [`MAX_PIXELS`]、[`MAX_SIDE_PX`] 的上限，那个在 [`plan_page`] 里。
pub fn page_dpi(page_pt: [f64; 2]) -> f64 {
    let area_sq_in = page_pt[0] * page_pt[1] / (72.0 * 72.0);
    (TARGET_PAGE_PIXELS / area_sq_in)
        .sqrt()
        .clamp(MIN_PAGE_DPI, MAX_PAGE_DPI)
}

/// 页面（显示的尺寸，pt）按 [`page_dpi`] 渲染；总像素超过 [`MAX_PIXELS`]、一边超过 [`MAX_SIDE_PX`] 时降低分辨率到刚好不超。
pub fn plan_page(page_pt: [f32; 2]) -> PagePlan {
    let (width_pt, height_pt) = (
        f64::from(page_pt[0]).max(1.0e-3),
        f64::from(page_pt[1]).max(1.0e-3),
    );
    let mut scale = page_dpi([width_pt, height_pt]) / 72.0;
    let pixels = width_pt * height_pt * scale * scale;
    if pixels > MAX_PIXELS as f64 {
        scale *= (MAX_PIXELS as f64 / pixels).sqrt();
    }
    scale = scale
        .min(MAX_SIDE_PX / width_pt)
        .min(MAX_SIDE_PX / height_pt);
    // 四舍五入成整数像素：碰到上限的时候，两边各多进一个像素会让总数超出一点（最多多出半个宽加半个高），
    // 这时改成往下取整，总数就不会超
    let size = |round: fn(f64) -> f64| {
        (
            round(width_pt * scale).max(1.0) as u32,
            round(height_pt * scale).max(1.0) as u32,
        )
    };
    let (mut width, mut height) = size(f64::round);
    if u64::from(width) * u64::from(height) > MAX_PIXELS
        || f64::from(width) > MAX_SIDE_PX
        || f64::from(height) > MAX_SIDE_PX
    {
        (width, height) = size(f64::floor);
    }
    PagePlan {
        width,
        height,
        px_per_pt: [f64::from(width) / width_pt, f64::from(height) / height_pt],
    }
}

/// 原页面那一遍的位图上的位置，按排版换成纸张坐标（pt，原点在纸的左上角，y 向下）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageMap {
    px_per_pt: [f64; 2],
    page_pt: [f64; 2],
    /// 页面落在纸上的矩形：左、上、右、下。
    placement: [f64; 4],
    rotated: bool,
    scale: f64,
}

impl PageMap {
    pub fn new(plan: &PagePlan, page_pt: [f32; 2], layout: &Layout) -> Self {
        Self {
            px_per_pt: plan.px_per_pt,
            page_pt: page_pt.map(f64::from),
            placement: layout.placement.map(f64::from),
            rotated: layout.rotated,
            scale: f64::from(layout.scale),
        }
    }

    /// 位图上的 `(x, y)`（像素，连续坐标）在纸上的位置（pt）。页面为了顺着纸张转了 90° 时，是逆时针转：
    /// 页面的上边到纸的左边，右边到上边，所以页面坐标 `(x, y)` 在转过之后的页面里是 `(y, 页宽 - x)`。
    pub fn to_paper(&self, x_px: f64, y_px: f64) -> [f64; 2] {
        let (x, y) = (x_px / self.px_per_pt[0], y_px / self.px_per_pt[1]);
        let (x, y) = if self.rotated {
            (y, self.page_pt[0] - x)
        } else {
            (x, y)
        };
        [
            self.placement[0] + x * self.scale,
            self.placement[1] + y * self.scale,
        ]
    }

    /// 位图上的矩形（左、上、右、下，像素）在纸上的外接矩形。
    pub fn rect_to_paper(&self, rect_px: [f64; 4]) -> [f32; 4] {
        let [left, top, right, bottom] = rect_px;
        bounds_of(&[
            self.to_paper(left, top),
            self.to_paper(right, top),
            self.to_paper(right, bottom),
            self.to_paper(left, bottom),
        ])
    }

    /// 位图上的一段长度（像素）换成印在纸上的 mm：按页面的分辨率换成 pt，再乘排版的缩放倍数。
    pub fn length_mm(&self, length_px: f64) -> f64 {
        let px_per_pt = (self.px_per_pt[0] + self.px_per_pt[1]) / 2.0;
        length_px / px_per_pt * self.scale * MM_PER_INCH / 72.0
    }

    /// 页面上每 pt 的像素数换算到纸上之前的分辨率（横纵取小的）：和打印那一遍比较用。
    pub fn px_per_page_pt(&self) -> f64 {
        self.px_per_pt[0].min(self.px_per_pt[1])
    }
}

/// 打印这一遍怎么渲染：设备的几何、网格倍数、位图覆盖的范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SheetPlan {
    pub geometry: DeviceGeometry,
    /// 网格是设备点的几分之一：每个渲染出来的像素对应 `divisor × divisor` 个设备点。标签模式是 1。
    pub divisor: u32,
    /// 位图左上角那一格在网格里的坐标（设备点除以 `divisor` 往下取整；设备点的原点是可打印区域的左上角，
    /// 所以纸张左上角那边是负的）。
    pub grid_origin: [i32; 2],
    /// 位图的宽、高（格）：盖住整张纸，可打印区域以外是白的。
    pub size: [u32; 2],
}

/// 一点的数量：pt 换成点数，四舍五入。
fn dots(pt: f32, dpi: u32) -> i64 {
    (f64::from(pt) * f64::from(dpi) / 72.0)
        .round()
        .clamp(-1.0e9, 1.0e9) as i64
}

/// 排版用的纸张和可打印区域（pt）还原成设备的点数：主进程向驱动问到的是点数，换成 pt 给引擎，这里是它的反运算，
/// 取整就能还原。数值不合理（有 0、负数）时返回 `None`。
pub fn plan_sheet(
    paper_pt: [f32; 2],
    printable_pt: [f32; 4],
    dpi: [u32; 2],
    label: bool,
) -> Option<SheetPlan> {
    let paper_px = [
        u32::try_from(dots(paper_pt[0], dpi[0])).ok()?,
        u32::try_from(dots(paper_pt[1], dpi[1])).ok()?,
    ];
    let origin_px = [
        i32::try_from(dots(printable_pt[0], dpi[0])).ok()?,
        i32::try_from(dots(printable_pt[1], dpi[1])).ok()?,
    ];
    let printable_px = [
        u32::try_from(dots(printable_pt[2] - printable_pt[0], dpi[0])).ok()?,
        u32::try_from(dots(printable_pt[3] - printable_pt[1], dpi[1])).ok()?,
    ];
    let geometry = DeviceGeometry::new(dpi, paper_px, origin_px, printable_px)?;

    let mut divisor = if label {
        1
    } else {
        render_divisor(dpi, IMAGE_DPI_CAP)
    };
    loop {
        let plan = sheet_extent(geometry, divisor);
        // 总像素超过上限时把网格放粗（标签模式也一样：上限比“不缩网格”优先）
        if u64::from(plan.size[0]) * u64::from(plan.size[1]) <= MAX_PIXELS
            && f64::from(plan.size[0]) <= MAX_SIDE_PX
            && f64::from(plan.size[1]) <= MAX_SIDE_PX
        {
            return Some(plan);
        }
        divisor += 1;
    }
}

/// 设备点除以 `divisor` 往下取整、往上取整的格子范围。
fn sheet_extent(geometry: DeviceGeometry, divisor: u32) -> SheetPlan {
    let k = i64::from(divisor.max(1));
    let (paper_w, paper_h) = (
        i64::from(geometry.paper_px[0]),
        i64::from(geometry.paper_px[1]),
    );
    let (origin_x, origin_y) = (
        i64::from(geometry.origin_px[0]),
        i64::from(geometry.origin_px[1]),
    );
    // 设备点的范围：[-origin, paper - origin)
    let first = [(-origin_x).div_euclid(k), (-origin_y).div_euclid(k)];
    let last = [
        -((origin_x - paper_w).div_euclid(k)),
        -((origin_y - paper_h).div_euclid(k)),
    ];
    SheetPlan {
        geometry,
        divisor,
        grid_origin: [first[0] as i32, first[1] as i32],
        size: [
            u32::try_from((last[0] - first[0]).max(1)).unwrap_or(1),
            u32::try_from((last[1] - first[1]).max(1)).unwrap_or(1),
        ],
    }
}

impl SheetPlan {
    /// 位图上的 `(x, y)`（像素，连续坐标）在纸上的位置（pt）。
    pub fn to_paper(&self, x_px: f64, y_px: f64) -> [f64; 2] {
        let k = f64::from(self.divisor);
        let dev_x =
            (x_px + f64::from(self.grid_origin[0])) * k + f64::from(self.geometry.origin_px[0]);
        let dev_y =
            (y_px + f64::from(self.grid_origin[1])) * k + f64::from(self.geometry.origin_px[1]);
        [
            dev_x * 72.0 / f64::from(self.geometry.dpi[0]),
            dev_y * 72.0 / f64::from(self.geometry.dpi[1]),
        ]
    }

    /// 位图上的矩形（左、上、右、下，像素）在纸上的外接矩形。
    pub fn rect_to_paper(&self, rect_px: [f64; 4]) -> [f32; 4] {
        let [left, top, right, bottom] = rect_px;
        bounds_of(&[
            self.to_paper(left, top),
            self.to_paper(right, top),
            self.to_paper(right, bottom),
            self.to_paper(left, bottom),
        ])
    }

    /// 网格每 pt 纸有几个像素（横纵取小的）。
    pub fn px_per_paper_pt(&self) -> f64 {
        let k = f64::from(self.divisor);
        let per_axis = |dpi: u32| f64::from(dpi) / 72.0 / k;
        per_axis(self.geometry.dpi[0]).min(per_axis(self.geometry.dpi[1]))
    }
}

/// 打印这一遍能不能省掉。标签模式一定要渲染（不平滑、点阵对齐，和原页面那一遍差得多）；别的模式，打印网格换算到
/// 页面上的分辨率（每 pt 纸的像素数 × 排版的缩放倍数）不低于原页面那一遍的 [`SAME_RESOLUTION_RATIO`]，两遍看到的
/// 是一样的东西，省掉。
pub fn needs_print_pass(
    label: bool,
    sheet: &SheetPlan,
    layout_scale: f32,
    page: &PagePlan,
) -> bool {
    if label {
        return true;
    }
    let on_page = sheet.px_per_paper_pt() * f64::from(layout_scale);
    let page_px_per_pt = page.px_per_pt[0].min(page.px_per_pt[1]);
    on_page < SAME_RESOLUTION_RATIO * page_px_per_pt
}

/// 一组点的外接矩形：左、上、右、下。
fn bounds_of(points: &[[f64; 2]]) -> [f32; 4] {
    let mut bounds = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for [x, y] in points {
        bounds[0] = bounds[0].min(*x);
        bounds[1] = bounds[1].min(*y);
        bounds[2] = bounds[2].max(*x);
        bounds[3] = bounds[3].max(*y);
    }
    bounds.map(|value| value as f32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::{LayoutInput, layout};
    use magpdf_ipc::messages::PrintScale;

    fn close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1.0e-6,
            "实际 {actual}，期望 {expected}"
        );
    }

    /// mm 换成 pt。
    const PT_PER_MM: f64 = 72.0 / 25.4;

    fn pixels(plan: &PagePlan) -> u64 {
        u64::from(plan.width) * u64::from(plan.height)
    }

    /// 实际的分辨率（dpi，横纵取小的）。
    fn dpi_of(plan: &PagePlan) -> f64 {
        plan.px_per_pt[0].min(plan.px_per_pt[1]) * 72.0
    }

    #[test]
    fn a4_stays_at_600_dpi_and_under_the_pixel_cap() {
        let a4 = [595.28, 841.89];
        close(page_dpi([f64::from(a4[0]), f64::from(a4[1])]), 600.0);
        let plan = plan_page(a4);
        assert_eq!((plan.width, plan.height), (4961, 7016));
        assert!(pixels(&plan) <= MAX_PIXELS);
        // 约 3500 万个像素
        assert!(
            (34_000_000..36_000_000).contains(&pixels(&plan)),
            "{}",
            pixels(&plan)
        );
        // 600 dpi 起步：比 A4 小一点的 A5、Letter 也是 600
        for page in [[419.53, 595.28], [612.0, 792.0], [419.53, 1190.0]] {
            let plan = plan_page(page);
            assert!(
                (dpi_of(&plan) - 600.0).abs() < 0.2,
                "{page:?}：{}",
                dpi_of(&plan)
            );
        }
    }

    #[test]
    fn a_4_by_6_inch_label_is_rendered_at_about_816_dpi() {
        // sqrt(1600 万 / 24 平方英寸) = 816.5 dpi，约 1600 万个像素
        let plan = plan_page([288.0, 432.0]);
        assert_eq!((plan.width, plan.height), (3266, 4899));
        assert!((dpi_of(&plan) - 816.5).abs() < 0.1, "{}", dpi_of(&plan));
        assert!(
            (15_900_000..16_100_000).contains(&pixels(&plan)),
            "{}",
            pixels(&plan)
        );
    }

    #[test]
    fn a_100_mm_square_is_rendered_at_about_1016_dpi() {
        // 100 mm = 3.937 英寸，面积 15.5 平方英寸，sqrt(1600 万 / 15.5) = 1016 dpi，正好 4000 × 4000
        let side = (100.0 * PT_PER_MM) as f32;
        let plan = plan_page([side, side]);
        assert_eq!((plan.width, plan.height), (4000, 4000));
        assert!((dpi_of(&plan) - 1016.0).abs() < 0.1, "{}", dpi_of(&plan));
    }

    #[test]
    fn pages_of_30_mm_and_smaller_are_rendered_at_2400_dpi() {
        // 30 × 30 mm：算出来 3387 dpi，封顶 2400，2835 × 2835 个像素（约 800 万，没到 1600 万）
        let side = (30.0 * PT_PER_MM) as f32;
        let plan = plan_page([side, side]);
        assert_eq!((plan.width, plan.height), (2835, 2835));
        assert!((dpi_of(&plan) - 2400.0).abs() < 0.5, "{}", dpi_of(&plan));
        assert!(pixels(&plan) < 9_000_000);
        // 更小的：25 mm、20 mm、10 mm 还是 2400 dpi
        for (mm, expected) in [(25.0, 2362), (20.0, 1890), (10.0, 945)] {
            let side = (mm * PT_PER_MM) as f32;
            let plan = plan_page([side, side]);
            assert_eq!((plan.width, plan.height), (expected, expected), "{mm} mm");
            assert!(
                (dpi_of(&plan) - 2400.0).abs() < 0.5,
                "{mm} mm：{}",
                dpi_of(&plan)
            );
        }
        // 窄而长的小标签（20 × 100 mm，面积 3.1 平方英寸，算出来 2272 dpi）：不到上限，约 1600 万个像素
        let plan = plan_page([(20.0 * PT_PER_MM) as f32, (100.0 * PT_PER_MM) as f32]);
        assert!((dpi_of(&plan) - 2272.0).abs() < 1.0, "{}", dpi_of(&plan));
        assert!(
            (15_900_000..16_100_000).contains(&pixels(&plan)),
            "{}",
            pixels(&plan)
        );
        // 小得离谱的页面：不会是 0 个像素，分辨率也不会超过上限
        let plan = plan_page([1.0, 1.0]);
        assert_eq!((plan.width, plan.height), (33, 33));
    }

    #[test]
    fn the_resolution_never_rises_with_the_page_size_and_stays_in_range() {
        let mut previous = f64::MAX;
        for side_mm in (5..=400).step_by(5) {
            let side = f64::from(side_mm) * PT_PER_MM;
            let dpi = page_dpi([side, side]);
            assert!(
                dpi <= previous,
                "{side_mm} mm：{dpi} 比前一个 {previous} 高"
            );
            previous = dpi;
            assert!(
                (MIN_PAGE_DPI..=MAX_PAGE_DPI).contains(&dpi),
                "{side_mm} mm：{dpi}"
            );

            let plan = plan_page([side as f32, side as f32]);
            assert!(pixels(&plan) <= MAX_PIXELS, "{side_mm} mm");
            let wanted_pixels = (side * dpi / 72.0).powi(2);
            if wanted_pixels <= MAX_PIXELS as f64 {
                // 没碰到像素上限：实际用的分辨率就是算出来的（宽高取整到整数像素，差不到 0.5%）
                assert!(
                    (dpi_of(&plan) / dpi - 1.0).abs() < 0.005,
                    "{side_mm} mm：算出 {dpi}，实际 {}",
                    dpi_of(&plan)
                );
            } else {
                // 碰到了：降到刚好不超
                assert!(
                    pixels(&plan) > MAX_PIXELS * 99 / 100,
                    "{side_mm} mm：{}",
                    pixels(&plan)
                );
            }
            if dpi > MIN_PAGE_DPI && dpi < MAX_PAGE_DPI {
                // 夹在上下限中间的这一段，总像素就是目标值（1600 万）
                assert!(
                    (15_800_000..16_200_000).contains(&pixels(&plan)),
                    "{side_mm} mm：{}",
                    pixels(&plan)
                );
            }
        }
    }

    #[test]
    fn big_pages_drop_the_resolution_to_fit_the_cap() {
        // A2：1191 × 1684 pt，600 dpi 要 1.39 亿像素
        let plan = plan_page([1190.55, 1683.78]);
        assert!(pixels(&plan) <= MAX_PIXELS, "{}", pixels(&plan));
        assert!(
            pixels(&plan) > MAX_PIXELS * 95 / 100,
            "降得太多：{}",
            pixels(&plan)
        );
        assert!(plan.px_per_pt[0] < 600.0 / 72.0);
        // A0（2384 × 3370 pt）：约 160 dpi，像素还是顶着上限
        let plan = plan_page([2383.94, 3370.39]);
        assert!(pixels(&plan) <= MAX_PIXELS, "{}", pixels(&plan));
        assert!(
            pixels(&plan) > MAX_PIXELS * 95 / 100,
            "降得太多：{}",
            pixels(&plan)
        );
        assert!((dpi_of(&plan) - 160.0).abs() < 2.0, "{}", dpi_of(&plan));
        // 极长的页面：一边不超过 ZXing 的上限
        let plan = plan_page([20.0, 20_000.0]);
        assert!(f64::from(plan.height) <= MAX_SIDE_PX);
        assert!(plan.width >= 1);
    }

    #[test]
    fn page_positions_map_onto_the_paper_without_rotation() {
        let page = [288.0, 432.0];
        let placed = layout(&LayoutInput {
            page,
            paper: [400.0, 500.0],
            printable: [0.0, 0.0, 400.0, 500.0],
            scale: PrintScale::Custom { percent: 50.0 },
            offset_mm: [0.0, 0.0],
        })
        .unwrap();
        let plan = plan_page(page);
        let map = PageMap::new(&plan, page, &placed);
        // 页面的左上角、右下角
        let [x, y] = map.to_paper(0.0, 0.0);
        close(x, placed.placement[0].into());
        close(y, placed.placement[1].into());
        let [x, y] = map.to_paper(f64::from(plan.width), f64::from(plan.height));
        close(x, placed.placement[2].into());
        close(y, placed.placement[3].into());
        // 页面上 100 pt 处，缩到 50% 之后离页面左边 50 pt
        let [x, _] = map.to_paper(100.0 * plan.px_per_pt[0], 0.0);
        close(x, f64::from(placed.placement[0]) + 50.0);
    }

    #[test]
    fn rotated_pages_turn_counter_clockwise() {
        // 横着的页面（400 × 200）放到竖着的纸（200 × 400）上：逆时针转 90°
        let page = [400.0, 200.0];
        let placed = layout(&LayoutInput {
            page,
            paper: [200.0, 400.0],
            printable: [0.0, 0.0, 200.0, 400.0],
            scale: PrintScale::Actual,
            offset_mm: [0.0, 0.0],
        })
        .unwrap();
        assert!(placed.rotated);
        let plan = plan_page(page);
        let map = PageMap::new(&plan, page, &placed);
        let at =
            |x_pt: f64, y_pt: f64| map.to_paper(x_pt * plan.px_per_pt[0], y_pt * plan.px_per_pt[1]);
        // 页面的右上角到纸的左上角，左上角到左下角，右下角到右上角
        let [x, y] = at(400.0, 0.0);
        close(x, 0.0);
        close(y, 0.0);
        let [x, y] = at(0.0, 0.0);
        close(x, 0.0);
        close(y, 400.0);
        let [x, y] = at(400.0, 200.0);
        close(x, 200.0);
        close(y, 0.0);
        // 外接矩形
        let rect = map.rect_to_paper([
            0.0,
            0.0,
            100.0 * plan.px_per_pt[0],
            50.0 * plan.px_per_pt[1],
        ]);
        assert!((rect[0] - 0.0).abs() < 1.0e-3);
        assert!((rect[1] - 300.0).abs() < 1.0e-3);
        assert!((rect[2] - 50.0).abs() < 1.0e-3);
        assert!((rect[3] - 400.0).abs() < 1.0e-3);
    }

    #[test]
    fn lengths_on_the_page_become_millimetres_on_the_paper() {
        let page = [288.0, 432.0];
        let placed = layout(&LayoutInput {
            page,
            paper: [288.0, 432.0],
            printable: [0.0, 0.0, 288.0, 432.0],
            scale: PrintScale::Custom { percent: 50.0 },
            offset_mm: [0.0, 0.0],
        })
        .unwrap();
        let plan = plan_page(page);
        let map = PageMap::new(&plan, page, &placed);
        // 页面上 1 pt 是 `px_per_pt` 个像素（4 × 6 英寸约 816 dpi，不是 600 dpi）；缩到 50% 之后是 0.5 pt = 0.1764 mm
        assert!(plan.px_per_pt[0] > 600.0 / 72.0 + 1.0);
        close(map.length_mm(plan.px_per_pt[0]), 0.5 * 25.4 / 72.0);
        close(map.length_mm(plan.px_per_pt[1]), 0.5 * 25.4 / 72.0);

        // 30 × 30 mm 的小页面按 2400 dpi 渲染，一个像素是 1/2400 英寸 = 0.01058 mm，实际大小不缩放
        let side = (30.0 * PT_PER_MM) as f32;
        let small = [side, side];
        let placed = layout(&LayoutInput {
            page: small,
            paper: small,
            printable: [0.0, 0.0, side, side],
            scale: PrintScale::Actual,
            offset_mm: [0.0, 0.0],
        })
        .unwrap();
        let plan = plan_page(small);
        let map = PageMap::new(&plan, small, &placed);
        // 宽高取整成整数像素之后每 pt 的像素数有一点差别：差不到 0.1%
        assert!((map.length_mm(1.0) - 25.4 / 2400.0).abs() < 25.4 / 2400.0 * 1.0e-3);
        // 页面右边缘的位置也跟着分辨率走
        let [x, y] = map.to_paper(f64::from(plan.width), f64::from(plan.height));
        close(x, f64::from(side));
        close(y, f64::from(side));
    }

    #[test]
    fn the_sheet_covers_the_whole_paper_on_the_device_grid() {
        // 4 × 6 英寸标签纸，203 dpi，整张都能打
        let paper = [288.0, 432.0];
        let plan = plan_sheet(paper, [0.0, 0.0, 288.0, 432.0], [203, 203], true).unwrap();
        assert_eq!(plan.divisor, 1);
        assert_eq!(plan.geometry.paper_px, [812, 1218]);
        assert_eq!(plan.geometry.origin_px, [0, 0]);
        assert_eq!(plan.size, [812, 1218]);
        assert_eq!(plan.grid_origin, [0, 0]);
        let [x, y] = plan.to_paper(203.0, 406.0);
        close(x, 72.0);
        close(y, 144.0);
    }

    #[test]
    fn the_sheet_origin_follows_the_unprintable_margin() {
        // 600 dpi 的 A4，四周 50 点（6 pt）不可打印；不是标签模式，网格就是 600 dpi
        let plan = plan_sheet(
            [595.32, 841.92],
            [6.0, 6.0, 589.32, 835.92],
            [600, 600],
            false,
        )
        .unwrap();
        assert_eq!(plan.divisor, 1);
        assert_eq!(plan.geometry.paper_px, [4961, 7016]);
        assert_eq!(plan.geometry.origin_px, [50, 50]);
        assert_eq!(plan.geometry.printable_px, [4861, 6916]);
        // 设备点 -50 是纸的左边缘
        assert_eq!(plan.grid_origin, [-50, -50]);
        assert_eq!(plan.size, [4961, 7016]);
        let [x, y] = plan.to_paper(0.0, 0.0);
        close(x, 0.0);
        close(y, 0.0);
        let [x, _] = plan.to_paper(50.0, 0.0);
        close(x, 6.0);
    }

    #[test]
    fn high_resolution_printers_are_rendered_on_a_coarser_grid() {
        // 1200 dpi：网格封顶 600 dpi，倍数是 2。不可打印边 99 点（奇数），设备点从 -99 开始，除以 2 往下取整是
        // -50，右边往上取整，位图比纸张的一半多一格
        let plan = plan_sheet(
            [595.32, 841.92],
            [5.94, 5.94, 589.32, 835.92],
            [1200, 1200],
            false,
        )
        .unwrap();
        assert_eq!(plan.divisor, 2);
        assert_eq!(plan.geometry.paper_px, [9922, 14032]);
        assert_eq!(plan.geometry.origin_px, [99, 99]);
        assert_eq!(plan.grid_origin, [-50, -50]);
        assert_eq!(plan.size, [4962, 7017]);
        close(plan.px_per_paper_pt(), 600.0 / 72.0);
        // 格子 (0, 0) 的左上角是设备点 (0, 0)，也就是可打印区域的左上角
        let [x, y] = plan.to_paper(50.0, 50.0);
        close(x, 99.0 * 72.0 / 1200.0);
        close(y, 99.0 * 72.0 / 1200.0);
        // 标签模式不缩网格
        let label =
            plan_sheet([288.0, 432.0], [0.0, 0.0, 288.0, 432.0], [1200, 1200], true).unwrap();
        assert_eq!(label.divisor, 1);
    }

    #[test]
    fn a_huge_sheet_gets_a_coarser_grid_even_in_label_mode() {
        // A1 纸 600 dpi 的标签模式要 2 亿多像素，超过上限，网格放粗
        let plan = plan_sheet(
            [1683.78, 2383.94],
            [0.0, 0.0, 1683.78, 2383.94],
            [600, 600],
            true,
        )
        .unwrap();
        assert!(plan.divisor >= 2);
        assert!(u64::from(plan.size[0]) * u64::from(plan.size[1]) <= MAX_PIXELS);
    }

    #[test]
    fn unreasonable_device_numbers_are_rejected() {
        assert!(plan_sheet([0.0, 100.0], [0.0, 0.0, 10.0, 10.0], [203, 203], true).is_none());
        assert!(plan_sheet([100.0, 100.0], [0.0, 0.0, 0.0, 10.0], [203, 203], true).is_none());
        assert!(plan_sheet([100.0, 100.0], [0.0, 0.0, 10.0, 10.0], [0, 203], true).is_none());
    }

    #[test]
    fn the_print_pass_is_skipped_only_when_the_grid_is_as_fine_as_the_page() {
        let page = plan_page([595.28, 841.89]);
        let a4 = [595.28, 841.89];
        let full = [0.0, 0.0, a4[0], a4[1]];
        let at_600 = plan_sheet(a4, full, [600, 600], false).unwrap();
        // 600 dpi、实际大小：网格和原页面那一遍一样细，省掉
        assert!(!needs_print_pass(false, &at_600, 1.0, &page));
        // 缩到 50%：每 pt 页面只有一半的像素，要渲染
        assert!(needs_print_pass(false, &at_600, 0.5, &page));
        // 放大到 200%：比原页面那一遍还细，省掉
        assert!(!needs_print_pass(false, &at_600, 2.0, &page));
        // 300 dpi：粗一半
        let at_300 = plan_sheet(a4, full, [300, 300], false).unwrap();
        assert!(needs_print_pass(false, &at_300, 1.0, &page));
        // 标签模式一定要
        assert!(needs_print_pass(true, &at_600, 1.0, &page));
        // 页面太大、渲染时为了总像素上限降了分辨率的：和降了之后的比，不和 600 dpi 比
        let big = plan_page([1190.55, 1683.78]);
        let big_paper = [1190.55, 1683.78];
        let big_area = [0.0, 0.0, big_paper[0], big_paper[1]];
        let big_at_300 = plan_sheet(big_paper, big_area, [300, 300], false).unwrap();
        assert!(big.px_per_pt[0] < 600.0 / 72.0);
        // 300 dpi 是每 pt 4.17 个像素，页面那一遍降到了 4.47：差得多，要渲染
        assert!(needs_print_pass(false, &big_at_300, 1.0, &big));
        // 放大 10% 之后每 pt 页面 4.58 个像素，比页面那一遍的 95% 还多，省掉
        assert!(!needs_print_pass(false, &big_at_300, 1.1, &big));
    }

    #[test]
    fn the_print_pass_is_compared_with_the_finer_grid_of_small_pages() {
        // 4 × 6 英寸的页面那一遍约 816 dpi（每 pt 11.34 个像素）：600 dpi 的打印网格（每 pt 8.33 个像素）比它粗，
        // 要渲染；放大 25% 之后是 10.4，还是不够它的 95%（10.77），放大 30% 之后是 10.83，够了，省掉
        let label = [288.0, 432.0];
        let label_page = plan_page(label);
        let label_area = [0.0, 0.0, label[0], label[1]];
        let at_600 = plan_sheet(label, label_area, [600, 600], false).unwrap();
        assert!(needs_print_pass(false, &at_600, 1.0, &label_page));
        assert!(needs_print_pass(false, &at_600, 1.25, &label_page));
        assert!(!needs_print_pass(false, &at_600, 1.3, &label_page));

        // 30 × 30 mm 的页面按 2400 dpi（每 pt 33.3 个像素）：600 dpi 的网格放大到 3 倍（25）还不够它的 95%
        // （31.7），4 倍（33.3）够了
        let side = (30.0 * 72.0 / 25.4) as f32;
        let small = [side, side];
        let small_page = plan_page(small);
        let at_600 = plan_sheet(small, [0.0, 0.0, side, side], [600, 600], false).unwrap();
        assert!(needs_print_pass(false, &at_600, 1.0, &small_page));
        assert!(needs_print_pass(false, &at_600, 3.0, &small_page));
        assert!(!needs_print_pass(false, &at_600, 4.0, &small_page));
        // 标签模式不管页面多大都要
        assert!(needs_print_pass(true, &at_600, 4.0, &small_page));
    }
}
