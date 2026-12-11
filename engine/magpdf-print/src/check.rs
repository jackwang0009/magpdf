//! 打印设置的范围检查：主进程收到界面的请求时查一遍，任务进程收到任务时再查一遍（界面限制了的范围，
//! 这里不能当成已经限制了）。纯函数，哪个平台都能测。

use magpdf_ipc::messages::{PrintScale, PrintSettings};

use crate::error::PrintError;

/// 份数最多多少。
pub const MAX_COPIES: u32 = 999;
/// 自定义缩放比例的范围（百分数）。
pub const MIN_PERCENT: f32 = 1.0;
pub const MAX_PERCENT: f32 = 1000.0;
/// 打印偏移的范围：X、Y 各在 ±这么多 mm 之内。
pub const MAX_OFFSET_MM: f32 = 100.0;

/// 检查打印设置里的数值：打印机名不空、份数 1–999、自定义比例 1%–1000%、偏移在 ±100 mm 之内（不是
/// 有限的数一律不合法）。报错文字可以直接给用户看。驱动设置（`devmode`）和纸张编号不在这里查，那要问驱动。
pub fn check_settings(settings: &PrintSettings) -> Result<(), PrintError> {
    if settings.printer.trim().is_empty() {
        return Err(PrintError::Other("没有选打印机".to_owned()));
    }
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
    // `abs() <= 上限` 写成这样，NaN 也会落到报错里
    if !settings
        .offset_mm
        .iter()
        .all(|value| value.abs() <= MAX_OFFSET_MM)
    {
        return Err(PrintError::Other(format!(
            "打印偏移要在 ±{MAX_OFFSET_MM} mm 之内"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use magpdf_ipc::messages::{PrintAnnotations, PrintColor, PrintDuplex};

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
