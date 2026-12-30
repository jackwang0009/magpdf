//! 一页按打印设置落在纸上的排版（方案 9.4）。
//!
//! 纯计算，哪个平台都能编译、能测。预览（引擎进程的 `print.preview`）和真正打印（任务进程）都调
//! [`layout`]，所以预览里看到的位置就是打出来的位置。
//!
//! 坐标：纸张左上角是原点，x 向右、y 向下，单位 pt（1/72 英寸），只有偏移的单位是 mm。页面的尺寸是
//! 显示出来的尺寸（已经按页面自己的 `/Rotate` 转过）。
//!
//! 规则：
//! 1. 页面和纸张一横一竖时，页面逆时针转 90° 去顺着纸张（和驱动的“横向”一个方向）；正方形，或者方向本来
//!    就一致，不转。
//! 2. 实际大小、自定义比例：按这个倍数放，在**纸张**上居中。
//! 3. 适合纸张：等比放大或缩小到正好放进**可打印区域**，在可打印区域里居中。
//! 4. 缩小过大的页面：按实际大小放得进可打印区域就同“实际大小”，放不进才同“适合纸张”。
//! 5. 偏移（mm，向右、向下为正）在排好之后加上去。
//! 6. `page_outside`：加了偏移之后，页面的矩形有一部分落在可打印区域外面（留 [`TOLERANCE_PT`] 的容差）。
//!    这只是矩形的位置关系：物理打印机的可打印区域总比纸小，A4 的页打到 A4 纸上矩形总是伸出去一点，而页边
//!    多半是空白。界面要提示的“有内容打不出来”看渲染出来的像素，见 `render::content_outside_printable`，它在
//!    `page_outside` 为假时不用渲染，直接是假。
//! 7. `size_mismatch`：转过之后页面和纸张的宽或高相差 1 mm 以上。
//!
//! `fit_scale` = min(可打印宽 / 页宽, 可打印高 / 页高)，页面按转过之后的尺寸算，也就是整页都打出来最大能用
//! 的倍数。方案 11.7 的例子：4×6 英寸（288 × 432 pt）的页打到 100 × 150 mm（283.46 × 425.20 pt）的纸上，
//! 可打印区域取整张纸（标签打印机的驱动一般不留边）时 `fit_scale` = min(283.46 / 288, 425.20 / 432)
//! ≈ 0.984，界面提示“需要缩小到约 98%”。

use magpdf_ipc::messages::PrintScale;

/// 1 mm 合多少 pt。
pub const PT_PER_MM: f32 = 72.0 / 25.4;

/// 比较“放得下”“出了界”时留的容差（pt）：浮点误差和设备取整都比它小，不值得为 0.1 pt 的出入提示用户。
pub const TOLERANCE_PT: f32 = 0.5;

/// 判断页面和纸张尺寸不一样的阈值：1 mm。
pub const SIZE_MISMATCH_PT: f32 = PT_PER_MM;

/// 宽高差在这个范围内算正方形（pt）。
const SQUARE_TOLERANCE_PT: f32 = 0.01;

/// 排版的输入。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayoutInput {
    /// 页面显示出来的宽、高（pt）。
    pub page: [f32; 2],
    /// 纸张的宽、高（pt），已经按驱动设置的方向。
    pub paper: [f32; 2],
    /// 可打印区域：左、上、右、下（pt，纸张左上角为原点）。
    pub printable: [f32; 4],
    pub scale: PrintScale,
    /// 打印偏移 X、Y（mm，向右、向下为正）。
    pub offset_mm: [f32; 2],
}

/// 排版的结果。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Layout {
    /// 页面落在纸上的矩形：左、上、右、下（pt），已经加了偏移，可以超出纸张。转过 90° 的页面，这里是转过之后的。
    pub placement: [f32; 4],
    /// 页面为了顺着纸张的方向转了 90°（逆时针）。
    pub rotated: bool,
    /// 实际的缩放倍数（1 是实际大小）。
    pub scale: f32,
    /// 页面的矩形有一部分落在可打印区域外面（留 [`TOLERANCE_PT`] 的容差）。矩形的关系，不看那里有没有内容。
    pub page_outside: bool,
    /// 页面的尺寸和纸张不一样（差 1 mm 以上）。
    pub size_mismatch: bool,
    /// 整页都打出来最大能用的缩放倍数。
    pub fit_scale: f32,
}

impl Layout {
    /// 页面落在纸上的宽、高（pt）。
    pub fn placed_size(&self) -> [f32; 2] {
        [
            self.placement[2] - self.placement[0],
            self.placement[3] - self.placement[1],
        ]
    }
}

/// 输入不合法。报错文字可以直接给用户看。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum LayoutError {
    #[error("页面尺寸不合法")]
    Page,
    #[error("纸张尺寸不合法")]
    Paper,
    #[error("可打印区域不合法")]
    Printable,
    #[error("自定义缩放比例不合法")]
    Scale,
    #[error("打印偏移不合法")]
    Offset,
    /// 每张纸打印多页（[`crate::nup`]）。
    #[error("每张纸打印的页数只能是 2、4、6、9、16")]
    PagesPerSheet,
    #[error("要放的页超出了这一张纸的格数")]
    Slot,
    #[error("纸太小，一张排不下这么多页")]
    PaperTooSmall,
}

/// 页面或纸张是横的、竖的还是正方形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Orientation {
    Portrait,
    Landscape,
    Square,
}

fn orientation([width, height]: [f32; 2]) -> Orientation {
    if (width - height).abs() <= SQUARE_TOLERANCE_PT {
        Orientation::Square
    } else if width > height {
        Orientation::Landscape
    } else {
        Orientation::Portrait
    }
}

/// 页面一横一竖对着纸张时要转 90°。
pub fn needs_rotation(page: [f32; 2], paper: [f32; 2]) -> bool {
    match (orientation(page), orientation(paper)) {
        (Orientation::Square, _) | (_, Orientation::Square) => false,
        (page, paper) => page != paper,
    }
}

/// 页面、纸张的宽高要是有限的正数。
pub(crate) fn positive_size([width, height]: [f32; 2]) -> bool {
    width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0
}

/// 可打印区域要是有限的数、宽高是正的。
pub(crate) fn check_printable([left, top, right, bottom]: [f32; 4]) -> Result<(), LayoutError> {
    if ![left, top, right, bottom].iter().all(|v| v.is_finite()) || right <= left || bottom <= top {
        return Err(LayoutError::Printable);
    }
    Ok(())
}

/// 打印偏移要是有限的数。
pub(crate) fn check_offset(offset_mm: [f32; 2]) -> Result<(), LayoutError> {
    if !offset_mm.iter().all(|v| v.is_finite()) {
        return Err(LayoutError::Offset);
    }
    Ok(())
}

/// 页面的矩形（加了偏移的）有一部分落在可打印区域外面，留 [`TOLERANCE_PT`] 的容差（[`Layout::page_outside`]）。
pub(crate) fn outside_printable(placement: [f32; 4], printable: [f32; 4]) -> bool {
    let [left, top, right, bottom] = printable;
    placement[0] < left - TOLERANCE_PT
        || placement[1] < top - TOLERANCE_PT
        || placement[2] > right + TOLERANCE_PT
        || placement[3] > bottom + TOLERANCE_PT
}

/// 把一页排到纸上。预览和打印都用它；每张纸打印多页时用 [`crate::nup`]。
pub fn layout(input: &LayoutInput) -> Result<Layout, LayoutError> {
    if !positive_size(input.page) {
        return Err(LayoutError::Page);
    }
    if !positive_size(input.paper) {
        return Err(LayoutError::Paper);
    }
    check_printable(input.printable)?;
    check_offset(input.offset_mm)?;
    let [left, top, right, bottom] = input.printable;
    let custom = match input.scale {
        PrintScale::Custom { percent } => {
            if !percent.is_finite() || percent <= 0.0 {
                return Err(LayoutError::Scale);
            }
            Some(percent / 100.0)
        }
        _ => None,
    };

    let rotated = needs_rotation(input.page, input.paper);
    let [width, height] = if rotated {
        [input.page[1], input.page[0]]
    } else {
        input.page
    };
    let printable_width = right - left;
    let printable_height = bottom - top;
    let fit_scale = (printable_width / width).min(printable_height / height);

    let fits_unscaled =
        width <= printable_width + TOLERANCE_PT && height <= printable_height + TOLERANCE_PT;
    // 适合纸张在可打印区域里居中，别的在纸张上居中。
    let (scale, center_in_printable) = match input.scale {
        PrintScale::Actual => (1.0, false),
        PrintScale::Custom { .. } => (custom.unwrap_or(1.0), false),
        PrintScale::Fit => (fit_scale, true),
        PrintScale::Shrink if fits_unscaled => (1.0, false),
        PrintScale::Shrink => (fit_scale, true),
    };

    let placed_width = width * scale;
    let placed_height = height * scale;
    let (center_x, center_y) = if center_in_printable {
        ((left + right) / 2.0, (top + bottom) / 2.0)
    } else {
        (input.paper[0] / 2.0, input.paper[1] / 2.0)
    };
    let dx = input.offset_mm[0] * PT_PER_MM;
    let dy = input.offset_mm[1] * PT_PER_MM;
    let placement = [
        center_x - placed_width / 2.0 + dx,
        center_y - placed_height / 2.0 + dy,
        center_x + placed_width / 2.0 + dx,
        center_y + placed_height / 2.0 + dy,
    ];

    let page_outside = outside_printable(placement, input.printable);
    let size_mismatch = (width - input.paper[0]).abs() >= SIZE_MISMATCH_PT
        || (height - input.paper[1]).abs() >= SIZE_MISMATCH_PT;

    Ok(Layout {
        placement,
        rotated,
        scale,
        page_outside,
        size_mismatch,
        fit_scale,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 毫米换成 pt。
    fn mm(value: f32) -> f32 {
        value * PT_PER_MM
    }

    fn input(page: [f32; 2], paper: [f32; 2], scale: PrintScale) -> LayoutInput {
        LayoutInput {
            page,
            paper,
            printable: [0.0, 0.0, paper[0], paper[1]],
            scale,
            offset_mm: [0.0, 0.0],
        }
    }

    fn assert_close(actual: f32, expected: f32) {
        assert!(
            (actual - expected).abs() < 0.01,
            "实际 {actual}，期望 {expected}"
        );
    }

    fn assert_rect(actual: [f32; 4], expected: [f32; 4]) {
        for (a, e) in actual.iter().zip(expected) {
            assert_close(*a, e);
        }
    }

    const A4: [f32; 2] = [595.28, 841.89];
    const LETTER: [f32; 2] = [612.0, 792.0];

    #[test]
    fn label_4x6_inch_on_100x150_mm_paper_needs_about_98_percent() {
        // 方案 11.7 的例子：可打印区域取整张纸，fit_scale = min(283.46 / 288, 425.20 / 432)。
        let paper = [mm(100.0), mm(150.0)];
        let result = layout(&input([288.0, 432.0], paper, PrintScale::Actual)).unwrap();
        assert_close(result.fit_scale, 0.9843);
        assert!((result.fit_scale - 0.98).abs() < 0.005);
        assert!(result.size_mismatch);
        assert!(result.page_outside);
        assert!(!result.rotated);
        assert_close(result.scale, 1.0);
    }

    #[test]
    fn label_on_matching_paper_has_no_warnings() {
        let result = layout(&input([288.0, 432.0], [288.0, 432.0], PrintScale::Actual)).unwrap();
        assert!(!result.size_mismatch);
        assert!(!result.page_outside);
        assert_close(result.fit_scale, 1.0);
        assert_rect(result.placement, [0.0, 0.0, 288.0, 432.0]);
    }

    #[test]
    fn actual_size_is_centered_on_the_paper() {
        // A4 的页放到 Letter 纸上：宽 595.28 < 612，高 841.89 > 792。
        let mut i = input(A4, LETTER, PrintScale::Actual);
        i.printable = [10.0, 10.0, 602.0, 782.0];
        let result = layout(&i).unwrap();
        assert_close(result.scale, 1.0);
        let [left, top, right, bottom] = result.placement;
        assert_close((left + right) / 2.0, 306.0);
        assert_close((top + bottom) / 2.0, 396.0);
        assert_close(right - left, 595.28);
        assert_close(bottom - top, 841.89);
        assert!(result.page_outside);
    }

    #[test]
    fn fit_scales_into_the_printable_area_and_centers_there() {
        // 可打印区域偏在纸的右边：居中按可打印区域，不按纸张。
        let mut i = input([200.0, 100.0], [400.0, 300.0], PrintScale::Fit);
        i.printable = [100.0, 20.0, 400.0, 270.0];
        let result = layout(&i).unwrap();
        assert_close(result.scale, 1.5);
        assert_rect(result.placement, [100.0, 70.0, 400.0, 220.0]);
        assert!(!result.page_outside);
        assert_close(result.fit_scale, 1.5);
    }

    #[test]
    fn fit_shrinks_a_large_page() {
        let result = layout(&input([1000.0, 500.0], [400.0, 300.0], PrintScale::Fit)).unwrap();
        assert_close(result.scale, 0.4);
        assert_rect(result.placement, [0.0, 50.0, 400.0, 250.0]);
        assert!(!result.page_outside);
    }

    #[test]
    fn shrink_keeps_actual_size_when_it_fits_the_printable_area() {
        let mut i = input([200.0, 100.0], [400.0, 300.0], PrintScale::Shrink);
        i.printable = [20.0, 20.0, 380.0, 280.0];
        let result = layout(&i).unwrap();
        assert_close(result.scale, 1.0);
        // 实际大小：在纸张上居中，不在可打印区域里居中。
        assert_rect(result.placement, [100.0, 100.0, 300.0, 200.0]);
        assert!(!result.page_outside);
    }

    #[test]
    fn shrink_scales_down_when_it_does_not_fit() {
        let mut i = input(A4, A4, PrintScale::Shrink);
        i.printable = [12.0, 12.0, 583.28, 829.89];
        let result = layout(&i).unwrap();
        let expected = (571.28f32 / 595.28).min(817.89 / 841.89);
        assert_close(result.scale, expected);
        assert!(result.scale < 1.0);
        assert!(!result.page_outside);
        assert_close(
            result.placement[0],
            12.0 + (571.28 - 595.28 * expected) / 2.0,
        );
    }

    #[test]
    fn shrink_does_not_enlarge_a_small_page() {
        let result = layout(&input([100.0, 100.0], [400.0, 300.0], PrintScale::Shrink)).unwrap();
        assert_close(result.scale, 1.0);
    }

    #[test]
    fn custom_scale_is_centered_on_the_paper() {
        let result = layout(&input(
            [200.0, 100.0],
            [400.0, 300.0],
            PrintScale::Custom { percent: 50.0 },
        ))
        .unwrap();
        assert_close(result.scale, 0.5);
        assert_rect(result.placement, [150.0, 125.0, 250.0, 175.0]);
    }

    #[test]
    fn custom_scale_larger_than_the_paper_goes_outside() {
        let result = layout(&input(
            [200.0, 100.0],
            [400.0, 300.0],
            PrintScale::Custom { percent: 400.0 },
        ))
        .unwrap();
        assert_close(result.scale, 4.0);
        assert!(result.page_outside);
        assert_rect(result.placement, [-200.0, -50.0, 600.0, 350.0]);
    }

    #[test]
    fn landscape_page_is_rotated_onto_portrait_paper() {
        let result = layout(&input([842.0, 595.0], [595.0, 842.0], PrintScale::Actual)).unwrap();
        assert!(result.rotated);
        assert_rect(result.placement, [0.0, 0.0, 595.0, 842.0]);
        assert!(!result.size_mismatch);
        assert!(!result.page_outside);
    }

    #[test]
    fn portrait_page_is_rotated_onto_landscape_paper() {
        let result = layout(&input([595.0, 842.0], [842.0, 595.0], PrintScale::Fit)).unwrap();
        assert!(result.rotated);
        assert_close(result.scale, 1.0);
    }

    #[test]
    fn matching_orientation_and_squares_are_not_rotated() {
        assert!(!needs_rotation([200.0, 100.0], [400.0, 300.0]));
        assert!(!needs_rotation([100.0, 200.0], [300.0, 400.0]));
        assert!(!needs_rotation([100.0, 100.0], [300.0, 400.0]));
        assert!(!needs_rotation([200.0, 100.0], [300.0, 300.0]));
        assert!(!needs_rotation([200.0, 200.004], [400.0, 300.0]));
        assert!(needs_rotation([200.0, 100.0], [300.0, 400.0]));
    }

    #[test]
    fn rotation_uses_the_rotated_size_for_fit_scale() {
        // 横向页面 400×200 转成 200×400，放进 100×200 的可打印区域，倍数是 0.5。
        let result = layout(&input([400.0, 200.0], [100.0, 200.0], PrintScale::Fit)).unwrap();
        assert!(result.rotated);
        assert_close(result.fit_scale, 0.5);
        assert_rect(result.placement, [0.0, 0.0, 100.0, 200.0]);
    }

    #[test]
    fn offset_is_added_after_layout() {
        let mut i = input([200.0, 100.0], [400.0, 300.0], PrintScale::Actual);
        i.offset_mm = [10.0, -5.0];
        let result = layout(&i).unwrap();
        assert_rect(
            result.placement,
            [
                100.0 + mm(10.0),
                100.0 - mm(5.0),
                300.0 + mm(10.0),
                200.0 - mm(5.0),
            ],
        );
    }

    #[test]
    fn offset_pushing_the_page_out_of_the_printable_area_is_reported() {
        let mut i = input([200.0, 100.0], [400.0, 300.0], PrintScale::Actual);
        i.printable = [10.0, 10.0, 390.0, 290.0];
        assert!(!layout(&i).unwrap().page_outside);
        // 往右 30 mm：右边到 300 + 85 = 385，还在里面；再往右 40 mm（113 pt）就出界。
        i.offset_mm = [30.0, 0.0];
        assert!(!layout(&i).unwrap().page_outside);
        i.offset_mm = [40.0, 0.0];
        assert!(layout(&i).unwrap().page_outside);
        i.offset_mm = [0.0, -40.0];
        assert!(layout(&i).unwrap().page_outside);
    }

    #[test]
    fn page_outside_has_half_point_tolerance() {
        let mut i = input([400.0, 300.0], [400.0, 300.0], PrintScale::Actual);
        i.printable = [0.2, 0.2, 399.8, 299.8];
        assert!(!layout(&i).unwrap().page_outside);
        i.printable = [1.0, 0.0, 400.0, 300.0];
        assert!(layout(&i).unwrap().page_outside);
    }

    #[test]
    fn size_mismatch_starts_at_one_millimetre() {
        let paper = [mm(100.0), mm(150.0)];
        let near = [mm(100.9), mm(150.0)];
        assert!(
            !layout(&input(near, paper, PrintScale::Actual))
                .unwrap()
                .size_mismatch
        );
        let far = [mm(101.1), mm(150.0)];
        assert!(
            layout(&input(far, paper, PrintScale::Actual))
                .unwrap()
                .size_mismatch
        );
        let tall = [mm(100.0), mm(148.9)];
        assert!(
            layout(&input(tall, paper, PrintScale::Actual))
                .unwrap()
                .size_mismatch
        );
    }

    #[test]
    fn size_mismatch_compares_the_rotated_page() {
        let paper = [mm(100.0), mm(150.0)];
        let page = [mm(150.0), mm(100.0)];
        let result = layout(&input(page, paper, PrintScale::Actual)).unwrap();
        assert!(result.rotated);
        assert!(!result.size_mismatch);
    }

    #[test]
    fn invalid_input_is_rejected() {
        let good = input([200.0, 100.0], [400.0, 300.0], PrintScale::Actual);
        assert_eq!(
            layout(&LayoutInput {
                page: [0.0, 100.0],
                ..good
            }),
            Err(LayoutError::Page)
        );
        assert_eq!(
            layout(&LayoutInput {
                page: [f32::NAN, 100.0],
                ..good
            }),
            Err(LayoutError::Page)
        );
        assert_eq!(
            layout(&LayoutInput {
                paper: [400.0, -1.0],
                ..good
            }),
            Err(LayoutError::Paper)
        );
        assert_eq!(
            layout(&LayoutInput {
                printable: [10.0, 10.0, 10.0, 200.0],
                ..good
            }),
            Err(LayoutError::Printable)
        );
        assert_eq!(
            layout(&LayoutInput {
                printable: [0.0, 0.0, f32::INFINITY, 200.0],
                ..good
            }),
            Err(LayoutError::Printable)
        );
        assert_eq!(
            layout(&LayoutInput {
                offset_mm: [f32::NAN, 0.0],
                ..good
            }),
            Err(LayoutError::Offset)
        );
        assert_eq!(
            layout(&LayoutInput {
                scale: PrintScale::Custom { percent: 0.0 },
                ..good
            }),
            Err(LayoutError::Scale)
        );
        assert_eq!(
            layout(&LayoutInput {
                scale: PrintScale::Custom { percent: f32::NAN },
                ..good
            }),
            Err(LayoutError::Scale)
        );
    }
}
