//! 标签打印机的判断（方案 11.7）：对话框据此默认打开“标签模式”。纯函数，哪个平台都能测。
//!
//! 两条线索，满足一条就算：
//! - 分辨率是 203 dpi：热敏标签打印机最常见的 8 点 / mm，办公室的激光和喷墨打印机没有这个分辨率；
//! - 驱动名里有常见标签打印机厂商的字样（不分大小写）。
//!
//! 判断不准时用户在对话框里自己切标签模式，所以宁可漏掉也不要把办公室打印机误判成标签打印机；
//! 英文的字样只认出现在单词开头的，免得 `TSC` 匹配到别的词中间。

/// 标签打印机的分辨率（dpi）：8 点 / mm。
const LABEL_DPI: u32 = 203;

/// 驱动名里出现就算标签打印机的字样，写成小写。
const DRIVER_KEYWORDS: &[&str] = &[
    "zdesigner",
    "zebra",
    "tsc",
    "gprinter",
    "佳博",
    "xprinter",
    "芯烨",
    "hprt",
    "汉印",
    "godex",
    "argox",
    "honeywell",
    "postek",
    "datamax",
    "sato",
    "dymo",
    "brother ql",
    "rollo",
    "munbyn",
    "新北洋",
    "snbc",
];

/// 这台打印机看上去是不是标签打印机。
pub fn looks_like_label_printer(driver: &str, dpi: [u32; 2]) -> bool {
    dpi.contains(&LABEL_DPI) || driver_is_label(driver)
}

fn driver_is_label(driver: &str) -> bool {
    let lower = driver.to_lowercase();
    DRIVER_KEYWORDS
        .iter()
        .any(|keyword| contains_at_word_start(&lower, keyword))
}

/// `text` 里有没有以单词开头的位置出现 `keyword`：前一个字符不是 ASCII 字母或数字。
/// 中文的字样没有单词的说法，前一个字符不用管。
fn contains_at_word_start(text: &str, keyword: &str) -> bool {
    let mut from = 0;
    while let Some(found) = text[from..].find(keyword) {
        let start = from + found;
        let boundary = !keyword.is_ascii()
            || text[..start]
                .chars()
                .next_back()
                .is_none_or(|before| !before.is_ascii_alphanumeric());
        if boundary {
            return true;
        }
        // 往后挪一个字符再找（挪一个字节可能落在多字节字符中间）
        from = start + text[start..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpi_203_is_a_label_printer() {
        assert!(looks_like_label_printer("Generic / Text Only", [203, 203]));
        assert!(looks_like_label_printer("Unknown", [203, 300]));
        assert!(looks_like_label_printer("Unknown", [300, 203]));
    }

    #[test]
    fn office_printers_are_not_label_printers() {
        assert!(!looks_like_label_printer(
            "Microsoft Print To PDF",
            [600, 600]
        ));
        assert!(!looks_like_label_printer(
            "HP Universal Printing PCL 6",
            [600, 600]
        ));
        assert!(!looks_like_label_printer(
            "Canon Generic Plus UFR II",
            [1200, 1200]
        ));
        assert!(!looks_like_label_printer(
            "Microsoft XPS Document Writer v4",
            [600, 600]
        ));
        assert!(!looks_like_label_printer("", [600, 600]));
        // 传真机常见的 200 dpi 不是标签打印机的分辨率
        assert!(!looks_like_label_printer(
            "Microsoft Shared Fax Driver",
            [200, 200]
        ));
    }

    #[test]
    fn common_label_printer_drivers_are_recognized() {
        for driver in [
            "ZDesigner ZD420-203dpi ZPL",
            "Zebra ZT410",
            "TSC TTP-244 Pro",
            "Gprinter GP-1324D",
            "佳博 GP-3120TU",
            "Xprinter XP-420B",
            "芯烨 XP-365B",
            "HPRT HT300",
            "汉印 HM-A300",
            "Godex G500",
            "Argox OS-214 plus",
            "Honeywell PC42t",
            "Postek C168",
            "Datamax-O'Neil E-4205A",
            "DYMO LabelWriter 450",
            "Brother QL-820NWB",
        ] {
            assert!(looks_like_label_printer(driver, [300, 300]), "{driver}");
        }
    }

    #[test]
    fn driver_matching_ignores_case() {
        assert!(looks_like_label_printer("zdesigner zd230", [300, 300]));
        assert!(looks_like_label_printer("ZEBRA ZD620", [300, 300]));
        assert!(looks_like_label_printer("tsc ttp-247", [300, 300]));
    }

    #[test]
    fn short_keywords_must_start_a_word() {
        // “tsc” 出现在单词中间不算
        assert!(!looks_like_label_printer(
            "Dutschland Laser 5000",
            [600, 600]
        ));
        assert!(looks_like_label_printer(
            "Generic TSC-Compatible",
            [600, 600]
        ));
        assert!(looks_like_label_printer("Label (TSC)", [600, 600]));
    }

    #[test]
    fn chinese_keywords_work_in_the_middle_of_a_name() {
        assert!(looks_like_label_printer(
            "条码打印机 佳博 GP-1124T",
            [300, 300]
        ));
        assert!(looks_like_label_printer("某某汉印热敏标签机", [300, 300]));
    }
}
