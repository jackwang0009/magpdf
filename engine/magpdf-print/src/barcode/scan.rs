//! 条码检查的渲染和读码：用 PDFium 渲染两遍，用 ZXing-C++ 读条码，把 [`super::grid`]、[`super::measure`]、
//! [`super::pairing`] 串起来。要开 `check` 特性（引擎进程用）。
//!
//! 渲染复用 [`crate::render::render_strips`]：一条一条画，每条转成亮度拼进一张 8 位的图，不会同时有整页的 BGRA。
//! 两遍的图不同时留着：原页面那一遍读完、量完就放掉，再画打印那一遍。

use magpdf_ipc::messages::{
    BarcodeSymbology, PrintAnnotations, PrintCheck, PrintLayoutCheckParams, PrintScale,
};
use pdfium_sys::{Bitmap, Page, Rotation};
use zxing_sys::{Barcode, Format, LumaImage, ReadOptions, read_barcodes};

use super::CheckError;
use super::grid::{PageMap, PagePlan, SheetPlan, needs_print_pass, plan_page, plan_sheet};
use super::measure::{Luma, Quad, Shape, measure};
use super::pairing::{PageHit, SheetHit, assemble, printable_area};
use crate::geometry::PixelBox;
use crate::layout::{Layout, LayoutInput, layout};
use crate::nup::{nup_place, nup_sheet};
use crate::render::{RenderStyle, StripPlan, render_strips, rotation_of};

/// ZXing 的码制换成协议里的 [`BarcodeSymbology`]。认得、这里没列的归 `other`；GS1-128 是 `code128`（内容
/// 以 FNC1 开头，ZXing 不单列），GS1 DataBar 的各种变体都是 `dataBar`，ITF-14 是 `itf`，ISBN 是 `ean13`。
pub fn symbology_of(format: Format) -> BarcodeSymbology {
    match format {
        Format::CODE128 => BarcodeSymbology::Code128,
        Format::CODE39 | Format::CODE39_STD | Format::CODE39_EXT | Format::CODE32 | Format::PZN => {
            BarcodeSymbology::Code39
        }
        Format::CODE93 => BarcodeSymbology::Code93,
        Format::CODABAR => BarcodeSymbology::Codabar,
        Format::EAN13 | Format::ISBN => BarcodeSymbology::Ean13,
        Format::EAN8 => BarcodeSymbology::Ean8,
        Format::UPCA => BarcodeSymbology::UpcA,
        Format::UPCE => BarcodeSymbology::UpcE,
        Format::ITF | Format::ITF14 => BarcodeSymbology::Itf,
        Format::DATA_BAR
        | Format::DATA_BAR_OMNI
        | Format::DATA_BAR_STACKED
        | Format::DATA_BAR_STACKED_OMNI
        | Format::DATA_BAR_LIMITED
        | Format::DATA_BAR_EXPANDED
        | Format::DATA_BAR_EXPANDED_STACKED => BarcodeSymbology::DataBar,
        Format::QR_CODE | Format::QR_CODE_MODEL1 | Format::QR_CODE_MODEL2 => {
            BarcodeSymbology::QrCode
        }
        Format::MICRO_QR_CODE => BarcodeSymbology::MicroQrCode,
        Format::DATA_MATRIX => BarcodeSymbology::DataMatrix,
        Format::PDF417 | Format::COMPACT_PDF417 => BarcodeSymbology::Pdf417,
        Format::AZTEC | Format::AZTEC_CODE | Format::AZTEC_RUNE => BarcodeSymbology::Aztec,
        Format::MAXICODE => BarcodeSymbology::MaxiCode,
        _ => BarcodeSymbology::Other,
    }
}

/// 这种码制怎么量模块宽度；`None` 是不量（MaxiCode）。
pub(super) fn shape_of(format: Format) -> Option<Shape> {
    match format {
        Format::MAXICODE => None,
        Format::PDF417
        | Format::COMPACT_PDF417
        | Format::MICRO_PDF417
        | Format::DATA_BAR_STACKED
        | Format::DATA_BAR_STACKED_OMNI
        | Format::DATA_BAR_EXPANDED_STACKED => Some(Shape::Stacked),
        Format::QR_CODE
        | Format::QR_CODE_MODEL1
        | Format::QR_CODE_MODEL2
        | Format::MICRO_QR_CODE
        | Format::RMQR_CODE
        | Format::DATA_MATRIX
        | Format::AZTEC
        | Format::AZTEC_CODE
        | Format::AZTEC_RUNE => Some(Shape::Matrix),
        _ => Some(Shape::Linear),
    }
}

/// ZXing 的选项：更仔细地找、也找转了 90° 的（标签常常横着放）、大图先缩小再找；不找反色的（打印机只打黑，
/// 反色的码多数扫描枪也读不了，还要多花一遍时间）；带错误的结果不要。
pub(super) fn read_options() -> ReadOptions {
    ReadOptions {
        try_harder: true,
        try_rotate: true,
        try_invert: false,
        try_downscale: true,
        return_errors: false,
        ..ReadOptions::default()
    }
}

fn failed(error: impl std::fmt::Display) -> CheckError {
    CheckError::Failed(error.to_string())
}

/// ZXing 的角点（整数像素）换成量模块用的四边形。
pub(super) fn quad_of(barcode: &Barcode) -> Quad {
    barcode
        .position
        .map(|point| [f64::from(point.x), f64::from(point.y)])
}

/// 8 位亮度，系数和 ZXing 自己转灰度时一样。
pub(super) fn luma_of(blue: u8, green: u8, red: u8) -> u8 {
    ((306 * u32::from(red) + 601 * u32::from(green) + 117 * u32::from(blue) + 512) >> 10) as u8
}

/// 把渲染出来的一条（BGRA）转成亮度，写进宽 `width`、高 `height` 的整张图里 `(left, top)` 起的位置；
/// 伸出整张图（四边）的部分不要。
fn put_strip(bitmap: &Bitmap, image: &mut [u8], size: (usize, usize), at: (i64, i64)) {
    let (width, height) = size;
    let columns = bitmap.width() as usize;
    // 左边伸出图外的列不要，剩下的从图的第 `left` 列起放，放不下的右边的也不要
    let skip = if at.0 < 0 {
        usize::try_from(at.0.unsigned_abs()).map_or(columns, |skip| skip.min(columns))
    } else {
        0
    };
    let left = usize::try_from(at.0).unwrap_or(0);
    let count = (columns - skip).min(width.saturating_sub(left));
    if count == 0 {
        return;
    }
    for y in 0..bitmap.height() {
        // 上边伸出图外的行不要
        let Ok(row_index) = usize::try_from(at.1 + i64::from(y)) else {
            continue;
        };
        if row_index >= height {
            break;
        }
        let start = row_index * width + left;
        let Some(target) = image.get_mut(start..start + count) else {
            continue;
        };
        let row = bitmap.row(y).as_chunks::<4>().0;
        for (out, pixel) in target.iter_mut().zip(row.iter().skip(skip)) {
            *out = luma_of(pixel[0], pixel[1], pixel[2]);
        }
    }
}

/// 原页面那一遍：页面本身，显示的方向，整页，做边缘平滑（批注按参数）。分辨率见 [`PagePlan`]。
fn render_page(page: &Page<'_>, plan: &PagePlan, annotations: bool) -> Result<Vec<u8>, CheckError> {
    let (width, height) = (plan.width as usize, plan.height as usize);
    let mut image = vec![255_u8; width * height];
    let whole = PixelBox::new(
        0,
        0,
        i32::try_from(plan.width).map_err(failed)?,
        i32::try_from(plan.height).map_err(failed)?,
    );
    let strips = StripPlan {
        placement: whole,
        clip: whole,
        divisor: 1,
        rotation: Rotation::None,
        style: RenderStyle {
            gray: false,
            annotations,
            label: false,
        },
    };
    render_strips(page, &strips, |bitmap, dest| {
        put_strip(
            bitmap,
            &mut image,
            (width, height),
            (i64::from(dest.left), i64::from(dest.top)),
        );
        Ok(())
    })
    .map_err(failed)?;
    Ok(image)
}

/// 打印这一遍：整张纸按打印出来的样子（网格、平滑和 `print_document` 一样），可打印区域以外是白的。
fn render_sheet(
    page: &Page<'_>,
    plan: &SheetPlan,
    placed: &Layout,
    annotations: bool,
    label: bool,
) -> Result<Vec<u8>, CheckError> {
    let (width, height) = (plan.size[0] as usize, plan.size[1] as usize);
    let mut image = vec![255_u8; width * height];
    let placement = plan.geometry.device_box(placed.placement);
    // 只画页面和可打印区域重叠的那一块，别处是白纸
    let Some(clip) = placement.intersect(&plan.geometry.device_clip()) else {
        return Ok(image);
    };
    let strips = StripPlan {
        placement,
        clip,
        divisor: plan.divisor,
        rotation: rotation_of(placed),
        style: RenderStyle {
            gray: false,
            annotations,
            label,
        },
    };
    let divisor = i64::from(plan.divisor.max(1));
    render_strips(page, &strips, |bitmap, dest| {
        // dest 是设备点，是网格的整数倍
        let left = i64::from(dest.left) / divisor - i64::from(plan.grid_origin[0]);
        let top = i64::from(dest.top) / divisor - i64::from(plan.grid_origin[1]);
        put_strip(bitmap, &mut image, (width, height), (left, top));
        Ok(())
    })
    .map_err(failed)?;
    Ok(image)
}

/// ZXing 找一维码时相邻两条扫描线的间隔（像素）：量条的高度时，量模块的小块上下多留这么多。
pub(super) fn row_step_of(width: u32, height: u32) -> f64 {
    (f64::from(width.max(height)) / 512.0).floor().max(1.0)
}

/// 读原页面那一遍的图：每个条码找位置、量模块宽度，换成纸张坐标。
fn read_page(image: &[u8], plan: &PagePlan, map: &PageMap) -> Result<Vec<PageHit>, CheckError> {
    let found = read(image, plan.width, plan.height)?;
    let view = Luma {
        data: image,
        width: plan.width as usize,
        height: plan.height as usize,
    };
    let row_step = row_step_of(plan.width, plan.height);
    Ok(found
        .into_iter()
        .map(|barcode| {
            let measured = measure(view, &quad_of(&barcode), shape_of(barcode.format), row_step);
            PageHit {
                symbology: symbology_of(barcode.format),
                text: barcode.text,
                rect: map.rect_to_paper(measured.bounds),
                module_mm: measured
                    .module_px
                    .map(|px| map.length_mm(px) as f32)
                    .filter(|mm| mm.is_finite() && *mm > 0.0),
            }
        })
        .collect())
}

/// 读打印这一遍的图：只要码制、内容、位置。一维码 ZXing 只给一行扫描线，竖向的范围和第一遍一样从条的图案量出来。
fn read_sheet(image: &[u8], plan: &SheetPlan) -> Result<Vec<SheetHit>, CheckError> {
    let found = read(image, plan.size[0], plan.size[1])?;
    let view = Luma {
        data: image,
        width: plan.size[0] as usize,
        height: plan.size[1] as usize,
    };
    let row_step = row_step_of(plan.size[0], plan.size[1]);
    Ok(found
        .into_iter()
        .map(|barcode| {
            let measured = measure(view, &quad_of(&barcode), shape_of(barcode.format), row_step);
            SheetHit {
                symbology: symbology_of(barcode.format),
                text: barcode.text,
                rect: plan.rect_to_paper(measured.bounds),
            }
        })
        .collect())
}

/// 用 ZXing 读一张亮度图，只留有效的。
fn read(image: &[u8], width: u32, height: u32) -> Result<Vec<Barcode>, CheckError> {
    let view = LumaImage::new(image, width, height).map_err(failed)?;
    let mut found = read_barcodes(&view, &read_options()).map_err(failed)?;
    found.retain(|barcode| barcode.valid);
    Ok(found)
}

/// 查一页（《接口协议》12.3 `print.check`）：这一页上有哪些条码，按打印设置排在纸上之后有没有问题。
///
/// 1. 排版用 [`layout`]，和预览、打印同一个。`sheet` 是 `None` 时纸张就是页面本身、整张都能打、实际大小、没有偏移；
///    每张纸打印多页（`sheet.per_sheet` 和 `slot` 都有）时用 [`nup_place`]，倍数、位置照这一页在纸上的样子，
///    `first_page` 是整个任务第一页显示出来的宽、高（纸怎么分照它定），这时必须给；
/// 2. 原页面那一遍：只渲染页面本身（分辨率按页面大小定，A4 是 600 dpi，小页面最高 2400 dpi，见 [`super::grid::page_dpi`]；
///    平滑），读出“页面上有哪些条码”，换成纸张坐标，量模块宽度；
/// 3. 打印那一遍：整张纸按打印机的点阵渲染（标签模式不平滑、不缩网格），读一遍，和第 2 步配对；
///    不是标签模式、打印网格不比第 2 步粗时两遍看到的一样，省掉；
/// 4. 拼结果（[`assemble`]）。
///
/// 两遍的图（一字节一个像素）不同时留着。只读，不改页面。
pub fn check_page(
    page: &Page<'_>,
    params: &PrintLayoutCheckParams,
    first_page: Option<[f32; 2]>,
) -> Result<PrintCheck, CheckError> {
    let page_pt = [page.width(), page.height()];
    let (paper, printable, scale, offset_mm) = match params.sheet {
        Some(sheet) => (sheet.paper, sheet.printable, sheet.scale, sheet.offset_mm),
        None => (
            page_pt,
            [0.0, 0.0, page_pt[0], page_pt[1]],
            PrintScale::Actual,
            [0.0, 0.0],
        ),
    };
    let per_sheet = params.sheet.and_then(|sheet| sheet.per_sheet);
    let placed = match per_sheet.zip(params.slot) {
        Some((per_sheet, slot)) => {
            let first_page =
                first_page.ok_or_else(|| CheckError::Failed("没给第一页的尺寸".to_owned()))?;
            let sheet = nup_sheet(paper, printable, per_sheet, first_page)?;
            nup_place(&sheet, slot.slot, page_pt, printable, offset_mm)?
        }
        None => layout(&LayoutInput {
            page: page_pt,
            paper,
            printable,
            scale,
            offset_mm,
        })?,
    };
    let annotations = params.annotations == PrintAnnotations::DocAndAnnots;
    let sheet_plan =
        plan_sheet(paper, printable, params.dpi, params.label).ok_or(CheckError::Device)?;

    let page_plan = plan_page(page_pt);
    let map = PageMap::new(&page_plan, page_pt, &placed);
    let page_hits = {
        let image = render_page(page, &page_plan, annotations)?;
        read_page(&image, &page_plan, &map)?
    };

    let sheet_hits = if needs_print_pass(params.label, &sheet_plan, placed.scale, &page_plan) {
        let image = render_sheet(page, &sheet_plan, &placed, annotations, params.label)?;
        Some(read_sheet(&image, &sheet_plan)?)
    } else {
        None
    };

    Ok(PrintCheck {
        barcodes: assemble(page_hits, sheet_hits, printable_area(paper, printable)),
        paper,
        placement: placed.placement,
        // 页面上的组件这里看不到：调用方（引擎进程）知道，由它填
        placeholders: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbologies_map_to_the_protocol_names() {
        let cases = [
            (Format::CODE128, BarcodeSymbology::Code128),
            (Format::CODE39, BarcodeSymbology::Code39),
            (Format::CODE39_STD, BarcodeSymbology::Code39),
            (Format::CODE39_EXT, BarcodeSymbology::Code39),
            (Format::CODE32, BarcodeSymbology::Code39),
            (Format::PZN, BarcodeSymbology::Code39),
            (Format::CODE93, BarcodeSymbology::Code93),
            (Format::CODABAR, BarcodeSymbology::Codabar),
            (Format::EAN13, BarcodeSymbology::Ean13),
            (Format::ISBN, BarcodeSymbology::Ean13),
            (Format::EAN8, BarcodeSymbology::Ean8),
            (Format::UPCA, BarcodeSymbology::UpcA),
            (Format::UPCE, BarcodeSymbology::UpcE),
            (Format::ITF, BarcodeSymbology::Itf),
            (Format::ITF14, BarcodeSymbology::Itf),
            (Format::DATA_BAR, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_OMNI, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_STACKED, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_STACKED_OMNI, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_LIMITED, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_EXPANDED, BarcodeSymbology::DataBar),
            (Format::DATA_BAR_EXPANDED_STACKED, BarcodeSymbology::DataBar),
            (Format::QR_CODE, BarcodeSymbology::QrCode),
            (Format::QR_CODE_MODEL1, BarcodeSymbology::QrCode),
            (Format::QR_CODE_MODEL2, BarcodeSymbology::QrCode),
            (Format::MICRO_QR_CODE, BarcodeSymbology::MicroQrCode),
            (Format::DATA_MATRIX, BarcodeSymbology::DataMatrix),
            (Format::PDF417, BarcodeSymbology::Pdf417),
            (Format::COMPACT_PDF417, BarcodeSymbology::Pdf417),
            (Format::AZTEC, BarcodeSymbology::Aztec),
            (Format::AZTEC_CODE, BarcodeSymbology::Aztec),
            (Format::AZTEC_RUNE, BarcodeSymbology::Aztec),
            (Format::MAXICODE, BarcodeSymbology::MaxiCode),
        ];
        for (format, expected) in cases {
            assert_eq!(symbology_of(format), expected, "{format:?}");
        }
    }

    #[test]
    fn unlisted_formats_are_other() {
        for format in [
            Format::RMQR_CODE,
            Format::MICRO_PDF417,
            Format::TELEPEN,
            Format::TELEPEN_ALPHA,
            Format::TELEPEN_NUMERIC,
            Format::DX_FILM_EDGE,
            Format::OTHER_BARCODE,
            Format::EAN5,
            Format::EAN2,
            Format::NONE,
            Format(0x7a7a),
        ] {
            assert_eq!(symbology_of(format), BarcodeSymbology::Other, "{format:?}");
        }
    }

    #[test]
    fn shapes_follow_how_the_symbol_is_built() {
        assert_eq!(shape_of(Format::MAXICODE), None);
        assert_eq!(shape_of(Format::CODE128), Some(Shape::Linear));
        assert_eq!(shape_of(Format::EAN13), Some(Shape::Linear));
        assert_eq!(shape_of(Format::DATA_BAR), Some(Shape::Linear));
        assert_eq!(shape_of(Format::TELEPEN), Some(Shape::Linear));
        assert_eq!(shape_of(Format::PDF417), Some(Shape::Stacked));
        assert_eq!(shape_of(Format::DATA_BAR_STACKED), Some(Shape::Stacked));
        assert_eq!(shape_of(Format::QR_CODE), Some(Shape::Matrix));
        assert_eq!(shape_of(Format::DATA_MATRIX), Some(Shape::Matrix));
        assert_eq!(shape_of(Format::AZTEC), Some(Shape::Matrix));
        assert_eq!(shape_of(Format::RMQR_CODE), Some(Shape::Matrix));
    }

    #[test]
    fn luma_matches_zxings_weights() {
        assert_eq!(luma_of(0, 0, 0), 0);
        assert_eq!(luma_of(255, 255, 255), 255);
        // 红 0.299、绿 0.587、蓝 0.114
        assert_eq!(luma_of(0, 0, 255), 76);
        assert_eq!(luma_of(0, 255, 0), 150);
        assert_eq!(luma_of(255, 0, 0), 29);
    }

    #[test]
    fn strips_are_clipped_to_the_image() {
        let strip = Bitmap::filled(2, 2, [0, 0, 0, 255]);
        let blank = || vec![255_u8; 6];
        // 3 × 2 的图，一条 2 × 2 的位图从 (2, 1) 起：只有 (2, 1) 一个像素落在图里
        let mut image = blank();
        put_strip(&strip, &mut image, (3, 2), (2, 1));
        assert_eq!(image, [255, 255, 255, 255, 255, 0]);
        // 从 (0, 1) 起：第 0 行不动，第 1 行的前两个像素
        let mut image = blank();
        put_strip(&strip, &mut image, (3, 2), (0, 1));
        assert_eq!(image, [255, 255, 255, 0, 0, 255]);
        // 左边伸出去一列：位图的第 1 列放在图的第 0 列
        let mut image = blank();
        put_strip(&strip, &mut image, (3, 2), (-1, 0));
        assert_eq!(image, [0, 255, 255, 0, 255, 255]);
        // 上边伸出去一行
        let mut image = blank();
        put_strip(&strip, &mut image, (3, 2), (1, -1));
        assert_eq!(image, [255, 0, 0, 255, 255, 255]);
        // 整个在图外面：什么也不动
        for at in [
            (3, 0),
            (0, 2),
            (-2, 0),
            (0, -2),
            (-100, -100),
            (i64::MIN, 0),
        ] {
            let mut image = blank();
            put_strip(&strip, &mut image, (3, 2), at);
            assert_eq!(image, blank(), "{at:?}");
        }
    }
}
