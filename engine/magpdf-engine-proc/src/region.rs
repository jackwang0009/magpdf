//! `render.region` 的取景（《接口协议》12.3）：页面上的一块（PDF 用户空间）画成多大的图，在整页的像素网格上取哪一块。
//!
//! 这里只算数：参数查得合不合法、裁到页面可见区域里、换算成显示方向上的像素。算完才有 [`RegionPlan`]，位图要等拿到
//! 它之后才分配，所以太大的请求连一个像素也不会分配。画是 [`pdfium_sys::render_rect`] 的事，和瓦片一样：整页当作
//! 画在 `surface` 那么大的像素网格上，位图只取其中 `pixels` 那一块，PDFium 不会先画整页再裁。

use magpdf_ipc::messages::{
    MAX_FRAME_BYTES, RENDER_REGION_DPI_MAX, RENDER_REGION_DPI_MIN, RENDER_REGION_MAX_PIXELS,
};
use pdfium_sys::{PageGeometry, PageSurface, PixelRect, Rect};

use crate::pdfium_thread::EngineError;

/// 太大了的说法：像素超过上限、编出来的 PNG 装不进一帧，都是这一句。
const TOO_LARGE: &str = "这一块太大了，请调低分辨率";

/// 一次 `render.region` 要画的东西。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionPlan {
    /// 实际画的那一块 `[left, bottom, right, top]`（PDF 用户空间），已经裁到页面的可见区域里。
    pub rect: [f32; 4],
    /// 整页在这个分辨率下的像素尺寸，和瓦片用的是同一个算法（[`PageSurface::of_size`]）。
    pub surface: PageSurface,
    /// 这一块在整页像素网格上的位置，宽高就是图的像素宽高。
    pub pixels: PixelRect,
}

/// 不用看页面就能查的参数：分辨率在范围里、`rect` 里的数都是有限的、左右上下没有颠倒。
/// 宽或高到底有没有 1 pt、画出来有多少像素，要裁到页面上之后才知道，见 [`plan`]。
pub fn check_args(rect: [f32; 4], dpi: u32) -> Result<(), EngineError> {
    if !(RENDER_REGION_DPI_MIN..=RENDER_REGION_DPI_MAX).contains(&dpi) {
        return Err(EngineError::InvalidArgument(
            "分辨率要在 36 到 1200 dpi 之间",
        ));
    }
    if !rect.iter().all(|value| value.is_finite()) {
        return Err(EngineError::InvalidArgument(
            "要画的区域里有不是有限数的坐标",
        ));
    }
    let [left, bottom, right, top] = rect;
    if left > right || bottom > top {
        return Err(EngineError::InvalidArgument(
            "要画的区域左右或上下颠倒了，应该是 [左, 下, 右, 上]",
        ));
    }
    Ok(())
}

/// 算出 `rect` 这一块在 `geometry` 这一页上怎么画。`rect` 伸出页面可见区域（CropBox 和 MediaBox 的交集，瓦片画的
/// 也是这个范围）的部分裁掉；图的像素宽高是显示方向上的宽高（pt）乘 `dpi / 72` 取整，至少 1。
///
/// 检查的先后：[`check_args`]，裁完宽高不到 1 pt，像素数超过上限。全都过了才返回计划，调用的人拿它去分配位图。
pub fn plan(geometry: &PageGeometry, rect: [f32; 4], dpi: u32) -> Result<RegionPlan, EngineError> {
    check_args(rect, dpi)?;
    let broken = || EngineError::Render("页面的尺寸或可见区域不合法".to_owned());
    let (visible, display) = geometry
        .bounds
        .zip(geometry.display_matrix())
        .ok_or_else(broken)?;
    if !(geometry.width.is_finite()
        && geometry.width > 0.0
        && geometry.height.is_finite()
        && geometry.height > 0.0)
    {
        return Err(broken());
    }

    let [left, bottom, right, top] = rect;
    let clipped = Rect {
        left: left.max(visible.left),
        bottom: bottom.max(visible.bottom),
        right: right.min(visible.right),
        top: top.min(visible.top),
    };
    // 整块在页面外面：裁出来的宽或高是负的（刚好贴着页边的是 0，算作不到 1 pt）
    if clipped.width() < 0.0 || clipped.height() < 0.0 {
        return Err(EngineError::InvalidArgument(
            "要画的区域整块都在页面外面，没有可画的内容",
        ));
    }
    if !(clipped.width() >= 1.0 && clipped.height() >= 1.0) {
        return Err(EngineError::InvalidArgument(
            "要画的区域（裁到页面范围之后）宽或高不到 1 pt",
        ));
    }

    // 显示坐标：左上角为原点，x 向右、y 向下；旋转和可见区域的原点都算在显示矩阵里
    let (x0, y0) = display.apply(clipped.left, clipped.bottom);
    let (x1, y1) = display.apply(clipped.right, clipped.top);
    let (left_d, right_d) = (x0.min(x1), x0.max(x1));
    let (top_d, bottom_d) = (y0.min(y1), y0.max(y1));

    // 像素数用 f64 算：先比上限，再转成整数，放大到离谱也不会溢出
    let per_pt = f64::from(dpi) / 72.0;
    let width = (f64::from(right_d - left_d) * per_pt).round().max(1.0);
    let height = (f64::from(bottom_d - top_d) * per_pt).round().max(1.0);
    if width * height > f64::from(RENDER_REGION_MAX_PIXELS) {
        return Err(EngineError::InvalidArgument(TOO_LARGE));
    }

    // 整页画成 surface 那么大（取整过，缩放和瓦片完全一样）。要的这一块的位置按这个实际的缩放算，
    // 才和 PDFium 画出来的对得上。
    let surface = PageSurface::of_size(geometry.width, geometry.height, dpi as f32 / 72.0);
    let place = |offset: f32, pixels: u32, size: f32| {
        (f64::from(offset) * f64::from(pixels) / f64::from(size))
            .round()
            .max(0.0) as u32
    };
    Ok(RegionPlan {
        rect: [clipped.left, clipped.bottom, clipped.right, clipped.top],
        surface,
        pixels: PixelRect {
            x: place(left_d, surface.width, geometry.width),
            y: place(top_d, surface.height, geometry.height),
            width: width as u32,
            height: height as u32,
        },
    })
}

/// 编出来的 PNG（Base64，`png_len` 个字符）装得进一帧吗：一帧最多 64 MiB（《接口协议》3.2），应答里除了图还有
/// 几十个字节的别的字段。噪点很多的图在像素上限之内也可能编出几十 MB，装不下的话主进程会认为连接坏了。
/// 装不下就按太大了拒绝。
pub fn check_fits_in_frame(png_len: usize) -> Result<(), EngineError> {
    /// 应答里图以外的部分留的余量。
    const ENVELOPE: usize = 4096;
    if png_len + ENVELOPE > MAX_FRAME_BYTES {
        return Err(EngineError::InvalidArgument(TOO_LARGE));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 可见区域是 `bounds`、`/Rotate` 是 `quarter_turns` 个 90° 的页面。
    fn page(bounds: [f32; 4], quarter_turns: i32) -> PageGeometry {
        let [left, bottom, right, top] = bounds;
        let (wide, high) = (right - left, top - bottom);
        let (width, height) = if quarter_turns % 2 == 0 {
            (wide, high)
        } else {
            (high, wide)
        };
        PageGeometry {
            index: 0,
            width,
            height,
            rotation: quarter_turns,
            bounds: Some(Rect {
                left,
                bottom,
                right,
                top,
            }),
        }
    }

    fn refusal(result: Result<RegionPlan, EngineError>) -> String {
        match result {
            Err(EngineError::InvalidArgument(message)) => message.to_owned(),
            other => panic!("应该报参数不合法：{other:?}"),
        }
    }

    /// 四个 `/Rotate`：可见区域 [100, 200, 400, 600]（300 × 400），要的一块 [150, 250, 250, 310]（100 × 60），
    /// 144 dpi（每 pt 两个像素）。下面的数是照《ISO 32000》对 `/Rotate` 的定义手算的（页面顺时针转几个 90° 显示：
    /// 0° 左上角是用户空间的左上角，90° 左上角是左下角，180° 是右下角，270° 是右上角），不是从代码里抄的。
    #[test]
    fn region_lands_where_the_rotation_puts_it() {
        // (rotate, 整页的像素尺寸, 这一块的左上角, 这一块的像素宽高)
        let cases = [
            (0, (600, 800), (100, 580), (200, 120)),
            (1, (800, 600), (100, 100), (120, 200)),
            (2, (600, 800), (300, 100), (200, 120)),
            (3, (800, 600), (580, 300), (120, 200)),
        ];
        for (turns, surface, origin, size) in cases {
            let what = format!("/Rotate {}", turns * 90);
            let planned = plan(
                &page([100.0, 200.0, 400.0, 600.0], turns),
                [150.0, 250.0, 250.0, 310.0],
                144,
            )
            .unwrap_or_else(|error| panic!("{what}：{error}"));
            assert_eq!(planned.rect, [150.0, 250.0, 250.0, 310.0], "{what}");
            assert_eq!(
                (planned.surface.width, planned.surface.height),
                surface,
                "{what}"
            );
            assert_eq!((planned.pixels.x, planned.pixels.y), origin, "{what}");
            assert_eq!(
                (planned.pixels.width, planned.pixels.height),
                size,
                "{what}"
            );
        }
    }

    /// 伸出可见区域的部分裁掉，应答里的 `rect` 是裁过之后的；只伸出一边的话只裁那一边。
    #[test]
    fn the_part_outside_the_visible_area_is_clipped() {
        let visible = [100.0, 200.0, 400.0, 600.0];
        // 比页面大得多：整个可见区域，不是 CropBox 以外的 MediaBox
        let all = plan(&page(visible, 0), [-1000.0, -1000.0, 5000.0, 5000.0], 72).unwrap();
        assert_eq!(all.rect, visible);
        assert_eq!(
            (
                all.pixels.x,
                all.pixels.y,
                all.pixels.width,
                all.pixels.height
            ),
            (0, 0, 300, 400)
        );
        // 只有右上角伸出去
        let corner = plan(&page(visible, 0), [350.0, 500.0, 500.0, 700.0], 72).unwrap();
        assert_eq!(corner.rect, [350.0, 500.0, 400.0, 600.0]);
        assert_eq!(
            (
                corner.pixels.x,
                corner.pixels.y,
                corner.pixels.width,
                corner.pixels.height
            ),
            (250, 0, 50, 100)
        );
        // 转过 90° 的页面：用户空间的右上角在显示出来的右下角
        let turned = plan(&page(visible, 1), [350.0, 500.0, 500.0, 700.0], 72).unwrap();
        assert_eq!(turned.rect, [350.0, 500.0, 400.0, 600.0]);
        assert_eq!(
            (
                turned.pixels.x,
                turned.pixels.y,
                turned.pixels.width,
                turned.pixels.height
            ),
            (300, 250, 100, 50)
        );
    }

    /// 像素宽高是 pt 乘 `dpi / 72` 取整，至少 1；整页的像素尺寸和瓦片用的算法一样。
    #[test]
    fn pixel_size_is_rounded_and_never_zero() {
        let visible = [0.0, 0.0, 595.28, 841.89];
        let at = |rect: [f32; 4], dpi| plan(&page(visible, 0), rect, dpi).unwrap();
        // 10.3 pt × 72 dpi = 10.3 像素 → 10；10.6 → 11
        let rounded = at([0.0, 0.0, 10.3, 10.6], 72);
        assert_eq!((rounded.pixels.width, rounded.pixels.height), (10, 11));
        // 刚好 1 pt、最低的 36 dpi：半个像素也要有 1 个
        let thin = at([20.0, 20.0, 21.0, 21.0], 36);
        assert_eq!((thin.pixels.width, thin.pixels.height), (1, 1));
        // 整页的像素尺寸和 PageSurface 的算法一样（瓦片也用它）
        let sheet = at([0.0, 0.0, 100.0, 100.0], 1200);
        assert_eq!(
            sheet.surface,
            PageSurface::of_size(595.28, 841.89, 1200.0 / 72.0)
        );
        // 要的一块在页边上：位置不会落到整页外面（两次取整最多多出 1 个像素，多出来的是纸外的白色）
        let edge = at([500.0, 700.0, 595.28, 841.89], 300);
        assert!(edge.pixels.x + edge.pixels.width <= edge.surface.width + 1);
        assert!(edge.pixels.y + edge.pixels.height <= edge.surface.height + 1);
    }

    /// 不合法的参数每一种都拒绝，都是参数不合法（3005），说法里写明是哪一种。
    #[test]
    fn every_kind_of_bad_argument_is_refused_with_a_message_that_says_why() {
        let geometry = page([0.0, 0.0, 300.0, 200.0], 0);
        let ok = [10.0, 10.0, 60.0, 60.0];
        // (哪一种, 区域, dpi, 说法里要提到的, 说法里不该有的)
        let cases: [(&str, [f32; 4], u32, &str, &str); 11] = [
            ("分辨率太低", ok, 35, "分辨率", "颠倒"),
            ("分辨率是 0", ok, 0, "分辨率", "颠倒"),
            ("分辨率太高", ok, 1201, "分辨率", "颠倒"),
            (
                "有 NaN",
                [10.0, f32::NAN, 60.0, 60.0],
                72,
                "不是有限数",
                "分辨率",
            ),
            (
                "有无穷",
                [10.0, 10.0, f32::INFINITY, 60.0],
                72,
                "不是有限数",
                "分辨率",
            ),
            ("左右颠倒", [60.0, 10.0, 10.0, 60.0], 72, "颠倒", "分辨率"),
            ("上下颠倒", [10.0, 60.0, 60.0, 10.0], 72, "颠倒", "分辨率"),
            (
                "宽是 0",
                [10.0, 10.0, 10.0, 60.0],
                72,
                "不到 1 pt",
                "页面外面",
            ),
            (
                "高不到 1 pt",
                [10.0, 10.0, 60.0, 10.9],
                72,
                "不到 1 pt",
                "页面外面",
            ),
            (
                "裁完宽不到 1 pt",
                [299.5, 10.0, 400.0, 60.0],
                72,
                "不到 1 pt",
                "页面外面",
            ),
            (
                "整块都在页面外",
                [400.0, 300.0, 500.0, 350.0],
                72,
                "页面外面",
                "不到 1 pt",
            ),
        ];
        for (what, rect, dpi, mentions, avoids) in cases {
            let message = refusal(plan(&geometry, rect, dpi));
            assert!(
                message.contains(mentions) && !message.contains(avoids),
                "{what}：说法是“{message}”，应该提到“{mentions}”，不该提“{avoids}”"
            );
        }
        // 只一边在页面外面也是整块在外面；刚好贴着页边（宽 0）是不到 1 pt
        assert!(refusal(plan(&geometry, [100.0, 300.0, 200.0, 350.0], 72)).contains("页面外面"));
        assert!(refusal(plan(&geometry, [300.0, 10.0, 400.0, 60.0], 72)).contains("不到 1 pt"));
        // 刚好 1 pt 的是可以的
        assert!(plan(&geometry, [10.0, 10.0, 11.0, 11.0], 72).is_ok());
        // 分辨率的两端是可以的
        assert!(plan(&geometry, ok, 36).is_ok());
        assert!(plan(&geometry, ok, 1200).is_ok());
        // 分辨率的说法里写的数，和常量对得上
        let range = refusal(plan(&geometry, ok, 35));
        assert!(
            range.contains(&RENDER_REGION_DPI_MIN.to_string())
                && range.contains(&RENDER_REGION_DPI_MAX.to_string()),
            "{range}"
        );
    }

    /// 像素上限：正好 1600 万可以，多一点不行；换几种方式凑出同一个数。
    #[test]
    fn the_pixel_limit_is_inclusive() {
        let limit = u64::from(RENDER_REGION_MAX_PIXELS);
        // 4000 × 4000 pt、72 dpi：每 pt 一个像素，正好是上限
        let square = page([0.0, 0.0, 4000.0, 4000.0], 0);
        let whole = [0.0, 0.0, 4000.0, 4000.0];
        let exact = plan(&square, whole, 72).unwrap();
        assert_eq!(
            u64::from(exact.pixels.width) * u64::from(exact.pixels.height),
            limit
        );
        // 高多一个像素
        let taller = page([0.0, 0.0, 4000.0, 4001.0], 0);
        let message = refusal(plan(&taller, [0.0, 0.0, 4000.0, 4001.0], 72));
        assert_eq!(message, "这一块太大了，请调低分辨率");
        // 转过 90°：显示出来的宽高换过来，像素数一样
        let turned = page([0.0, 0.0, 4000.0, 4000.0], 1);
        assert!(plan(&turned, whole, 72).is_ok());
        assert!(
            plan(
                &page([0.0, 0.0, 4000.0, 4001.0], 1),
                [0.0, 0.0, 4000.0, 4001.0],
                72
            )
            .is_err()
        );
        // 同一块换成 144 dpi，pt 少一半：2000 × 2000 pt 正好；多 1 dpi 就超过了
        let half = page([0.0, 0.0, 2000.0, 2000.0], 0);
        assert!(plan(&half, [0.0, 0.0, 2000.0, 2000.0], 144).is_ok());
        assert!(plan(&half, [0.0, 0.0, 2000.0, 2000.0], 145).is_err());
        // 1 × 16000000 像素的细条也是 1600 万，再多 1 个像素就不行（f32 到 2 的 24 次方之前的整数都是准的）
        let strip = page([0.0, 0.0, 1.0, 16_000_000.0], 0);
        assert!(plan(&strip, [0.0, 0.0, 1.0, 16_000_000.0], 72).is_ok());
        let longer = page([0.0, 0.0, 1.0, 16_000_001.0], 0);
        assert!(plan(&longer, [0.0, 0.0, 1.0, 16_000_001.0], 72).is_err());
    }

    /// 被拒绝的请求连位图都没有分配：计划是纯算数，位图要拿到计划才分配。下面的请求要是真去分配，
    /// 24 万 × 24 万像素是 230 GB，不是报错就是卡死；这里几乎是立刻返回，而且说法就是“太大了”。
    #[test]
    fn a_request_that_is_too_large_is_refused_by_arithmetic_alone() {
        // 最大的页（14400 pt，200 英寸）、最高的分辨率
        let huge = page([0.0, 0.0, 14400.0, 14400.0], 0);
        let started = std::time::Instant::now();
        let message = refusal(plan(&huge, [0.0, 0.0, 14400.0, 14400.0], 1200));
        assert_eq!(message, "这一块太大了，请调低分辨率");
        assert!(started.elapsed() < std::time::Duration::from_millis(100));
        // 比最大的页还大得多的怪页面：数字再大也不溢出
        let absurd = page([0.0, 0.0, 3.0e9, 3.0e9], 0);
        let message = refusal(plan(&absurd, [0.0, 0.0, 3.0e9, 3.0e9], 1200));
        assert_eq!(message, "这一块太大了，请调低分辨率");
    }

    /// 页面自己有问题（没有可见区域、尺寸不是正数）不是参数的错。
    #[test]
    fn a_broken_page_is_an_engine_error() {
        let mut geometry = page([0.0, 0.0, 300.0, 200.0], 0);
        geometry.bounds = None;
        assert!(matches!(
            plan(&geometry, [0.0, 0.0, 10.0, 10.0], 72),
            Err(EngineError::Render(_))
        ));
        let mut geometry = page([0.0, 0.0, 300.0, 200.0], 0);
        geometry.width = 0.0;
        assert!(matches!(
            plan(&geometry, [0.0, 0.0, 10.0, 10.0], 72),
            Err(EngineError::Render(_))
        ));
    }

    /// 编出来的图装不进一帧就拒绝（正好装得下的可以）。
    #[test]
    fn a_png_that_does_not_fit_in_a_frame_is_refused() {
        assert!(check_fits_in_frame(0).is_ok());
        assert!(check_fits_in_frame(MAX_FRAME_BYTES - 4096).is_ok());
        assert!(matches!(
            check_fits_in_frame(MAX_FRAME_BYTES - 4095),
            Err(EngineError::InvalidArgument("这一块太大了，请调低分辨率"))
        ));
    }
}
