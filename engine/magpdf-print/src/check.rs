//! 打印设置的范围检查：主进程收到界面的请求时查一遍，任务进程收到任务时再查一遍（界面限制了的范围，
//! 这里不能当成已经限制了）。打印校准页的纸张、打印偏移也在这里查，主进程和引擎用同一份。纯函数，哪个平台都能测。

use magpdf_ipc::messages::{
    CALIBRATION_MIN_PAPER_MM, PER_SHEET_CHOICES, PrintScale, PrintSettings,
};

use crate::error::PrintError;
use crate::layout::PT_PER_MM;

/// 份数最多多少。
pub const MAX_COPIES: u32 = 999;
/// 自定义缩放比例的范围（百分数）。
pub const MIN_PERCENT: f32 = 1.0;
pub const MAX_PERCENT: f32 = 1000.0;
/// 打印偏移的范围：X、Y 各在 ±这么多 mm 之内。
pub const MAX_OFFSET_MM: f32 = 100.0;

/// 校准页的纸张下限留这么多余量（mm）：纸张尺寸是从设备像素换算来的，有取整，60 mm 的纸在 203 dpi 下量出来可能
/// 是 59.94 mm。
const CALIBRATION_SLACK_MM: f32 = 0.5;
/// 校准页的纸张宽、高最大（pt），和引擎打印预览的上限一样。
const MAX_PAPER_PT: f32 = 20_000.0;

/// 打印机名不能空。
pub fn check_printer_name(printer: &str) -> Result<(), PrintError> {
    if printer.trim().is_empty() {
        return Err(PrintError::Other("没有选打印机".to_owned()));
    }
    Ok(())
}

/// 打印偏移 X、Y（mm）各在 ±[`MAX_OFFSET_MM`] 之内（不是有限的数一律不合法）。
pub fn check_offset(offset_mm: [f32; 2]) -> Result<(), PrintError> {
    // `abs() <= 上限` 写成这样，NaN 也会落到报错里
    if !offset_mm.iter().all(|value| value.abs() <= MAX_OFFSET_MM) {
        return Err(PrintError::Other(format!(
            "打印偏移要在 ±{MAX_OFFSET_MM} mm 之内"
        )));
    }
    Ok(())
}

/// 这张纸（宽、高，pt）能不能打校准页：是正常的数，宽和高都在 [`CALIBRATION_MIN_PAPER_MM`] mm 以上。
pub fn check_calibration_paper(paper: [f32; 2]) -> Result<(), PrintError> {
    // 写成 `> 0.0 && <= 上限`，NaN、无穷大都落到报错里
    if !paper.iter().all(|&side| side > 0.0 && side <= MAX_PAPER_PT) {
        return Err(PrintError::Other("纸张尺寸不合法".to_owned()));
    }
    let least = (CALIBRATION_MIN_PAPER_MM as f32 - CALIBRATION_SLACK_MM) * PT_PER_MM;
    if paper.iter().any(|&side| side < least) {
        return Err(PrintError::Other(format!(
            "纸张太小，打不了校准页：宽和高都要在 {CALIBRATION_MIN_PAPER_MM} mm 以上"
        )));
    }
    Ok(())
}

/// 检查打印设置里的数值：打印机名不空、份数 1–999、自定义比例 1%–1000%、偏移在 ±100 mm 之内（不是
/// 有限的数一律不合法），每张纸打印多页的页数是可选的几种、不和标签模式一起用。报错文字可以直接给用户看。
/// 驱动设置（`devmode`）和纸张编号不在这里查，那要问驱动。
pub fn check_settings(settings: &PrintSettings) -> Result<(), PrintError> {
    check_printer_name(&settings.printer)?;
    if !(1..=MAX_COPIES).contains(&settings.copies) {
        return Err(PrintError::Other(format!(
            "份数要在 1 到 {MAX_COPIES} 之间"
        )));
    }
    if let PrintScale::Custom { percent } = settings.scale
        && !(MIN_PERCENT..=MAX_PERCENT).contains(&percent)
    {
        return Err(PrintError::Other(format!(
            "自定义缩放比例要在 {MIN_PERCENT}% 到 {MAX_PERCENT}% 之间"
        )));
    }
    if let Some(per_sheet) = settings.per_sheet {
        if !PER_SHEET_CHOICES.contains(&per_sheet.pages) {
            let choices = PER_SHEET_CHOICES.map(|pages| pages.to_string()).join("、");
            return Err(PrintError::Other(format!(
                "每张纸打印的页数只能是 {choices}"
            )));
        }
        // 标签要按 1:1 打，缩进格子里条码容易扫不出；一张标签纸上排几个用拼版
        if settings.label {
            return Err(PrintError::Other("标签模式下不能一张纸打多页".to_owned()));
        }
    }
    check_offset(settings.offset_mm)
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::{
        PerSheet, PerSheetOrder, PrintAnnotations, PrintColor, PrintDuplex,
    };

    use super::*;

    fn settings() -> PrintSettings {
        PrintSettings {
            printer: "打印机".to_owned(),
            devmode: None,
            paper_id: None,
            copies: 1,
            collate: false,
            scale: PrintScale::Actual,
            duplex: PrintDuplex::None,
            color: PrintColor::Color,
            annotations: PrintAnnotations::DocAndAnnots,
            offset_mm: [0.0, 0.0],
            as_image: false,
            label: false,
            per_sheet: None,
        }
    }

    fn message(settings: &PrintSettings) -> String {
        check_settings(settings).unwrap_err().to_string()
    }

    #[test]
    fn ordinary_settings_pass() {
        assert!(check_settings(&settings()).is_ok());
        let mut edge = settings();
        edge.copies = 999;
        edge.scale = PrintScale::Custom { percent: 1000.0 };
        edge.offset_mm = [-100.0, 100.0];
        assert!(check_settings(&edge).is_ok());
        edge.scale = PrintScale::Custom { percent: 1.0 };
        assert!(check_settings(&edge).is_ok());
    }

    #[test]
    fn printer_name_is_required() {
        let mut empty = settings();
        empty.printer = "  ".to_owned();
        assert!(message(&empty).contains("没有选打印机"));
    }

    #[test]
    fn copies_must_be_between_1_and_999() {
        for copies in [0, 1000, u32::MAX] {
            let mut bad = settings();
            bad.copies = copies;
            assert!(message(&bad).contains("份数"), "{copies}");
        }
    }

    #[test]
    fn custom_scale_must_be_between_1_and_1000_percent() {
        for percent in [0.0, 0.99, 1000.5, -5.0, f32::NAN, f32::INFINITY] {
            let mut bad = settings();
            bad.scale = PrintScale::Custom { percent };
            assert!(message(&bad).contains("缩放比例"), "{percent}");
        }
    }

    #[test]
    fn several_pages_per_sheet_takes_only_the_offered_numbers_and_not_in_label_mode() {
        let per_sheet = |pages| PerSheet {
            pages,
            order: PerSheetOrder::Across,
            borders: true,
        };
        let mut chosen = settings();
        for pages in PER_SHEET_CHOICES {
            chosen.per_sheet = Some(per_sheet(pages));
            assert!(check_settings(&chosen).is_ok(), "{pages}");
        }
        for pages in [0, 1, 3, 8, 32] {
            chosen.per_sheet = Some(per_sheet(pages));
            assert_eq!(
                message(&chosen),
                "每张纸打印的页数只能是 2、4、6、9、16",
                "{pages}"
            );
        }
        chosen.per_sheet = Some(per_sheet(4));
        chosen.label = true;
        assert_eq!(message(&chosen), "标签模式下不能一张纸打多页");
        chosen.per_sheet = None;
        assert!(check_settings(&chosen).is_ok(), "标签模式本身没有问题");
    }

    #[test]
    fn calibration_needs_at_least_60_mm_paper() {
        let pt = |mm: f32| mm * PT_PER_MM;
        for paper in [
            [pt(60.0), pt(60.0)],
            // 203 dpi 下 60 mm 取整成 479 个像素
            [479.0 / 203.0 * 72.0, pt(100.0)],
            [595.28, 841.89],
            [20_000.0, pt(100.0)],
        ] {
            assert!(check_calibration_paper(paper).is_ok(), "{paper:?}");
        }
        for paper in [[pt(59.0), pt(297.0)], [pt(100.0), pt(40.0)]] {
            let message = check_calibration_paper(paper).unwrap_err().to_string();
            assert!(message.contains("60 mm"), "{paper:?} {message}");
        }
        for paper in [
            [f32::NAN, pt(100.0)],
            [pt(100.0), f32::INFINITY],
            [-pt(100.0), pt(100.0)],
            [0.0, pt(100.0)],
            [20_001.0, pt(100.0)],
        ] {
            let message = check_calibration_paper(paper).unwrap_err().to_string();
            assert!(message.contains("纸张尺寸不合法"), "{paper:?} {message}");
        }
    }

    #[test]
    fn offsets_must_stay_within_100_mm() {
        for offset in [
            [100.5, 0.0],
            [0.0, -100.5],
            [f32::NAN, 0.0],
            [0.0, f32::INFINITY],
        ] {
            let mut bad = settings();
            bad.offset_mm = offset;
            assert!(message(&bad).contains("偏移"), "{offset:?}");
        }
    }
}
