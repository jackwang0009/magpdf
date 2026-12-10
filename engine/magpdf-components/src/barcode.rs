//! 交给 Zint（`zint-sys`）编码的几种条码（《组件参数定义》4.6、4.7、第 5 节）：GS1-128、Code 39、EAN-13、
//! UPC-A、ITF-14、Data Matrix、PDF417。Code 128 和 QR 码还是原来的做法（引擎自己编的 Code 128、[`crate::qr`]）。
//!
//! 这里只管按参数编出条和可读文字的位置（[`draw`]），单位 pt，原点在左上角、y 向下，含码制要求的静区；
//! 画成 PDF 对象在引擎里。另有参数检查要用的几条规则：GS1 模 10 校验位、Code 39 的字符集、GS1 数据的写法。

use zint_sys::{Encoded, Options, ZintError, consts};

use crate::params::{self, Value};

pub use zint_sys::Align;

/// 码制。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Symbology {
    Gs1128,
    Code39,
    Ean13,
    UpcA,
    Itf14,
    DataMatrix,
    Pdf417,
}

impl Symbology {
    pub const ALL: [Self; 7] = [
        Self::Gs1128,
        Self::Code39,
        Self::Ean13,
        Self::UpcA,
        Self::Itf14,
        Self::DataMatrix,
        Self::Pdf417,
    ];

    /// 组件的种类名（`comp.place` 的 `type`）。
    pub fn kind(self) -> &'static str {
        match self {
            Self::Gs1128 => "gs1128",
            Self::Code39 => "code39",
            Self::Ean13 => "ean13",
            Self::UpcA => "upca",
            Self::Itf14 => "itf14",
            Self::DataMatrix => "datamatrix",
            Self::Pdf417 => "pdf417",
        }
    }

    pub fn from_kind(kind: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|symbology| symbology.kind() == kind)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Gs1128 => "GS1-128",
            Self::Code39 => "Code 39",
            Self::Ean13 => "EAN-13",
            Self::UpcA => "UPC-A",
            Self::Itf14 => "ITF-14",
            Self::DataMatrix => "Data Matrix",
            Self::Pdf417 => "PDF417",
        }
    }

    /// 二维码：主尺寸是模块的边长，没有条高和可读文字。
    pub fn is_2d(self) -> bool {
        matches!(self, Self::DataMatrix | Self::Pdf417)
    }

    fn zint(self) -> i32 {
        match self {
            Self::Gs1128 => consts::BARCODE_GS1_128,
            Self::Code39 => consts::BARCODE_CODE39,
            Self::Ean13 => consts::BARCODE_EAN13,
            Self::UpcA => consts::BARCODE_UPCA,
            Self::Itf14 => consts::BARCODE_ITF14,
            Self::DataMatrix => consts::BARCODE_DATAMATRIX,
            Self::Pdf417 => consts::BARCODE_PDF417,
        }
    }
}

/// ITF-14 的保护框。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bearer {
    /// 四周一圈（默认）。
    Frame,
    /// 只有上下两条。
    TopBottom,
    None,
}

impl Bearer {
    pub fn parse(text: &str) -> Self {
        match text {
            "topBottom" => Self::TopBottom,
            "none" => Self::None,
            _ => Self::Frame,
        }
    }
}

/// 编码用的参数，已经通过参数检查。长度都是 pt。
#[derive(Debug, Clone, PartialEq)]
pub struct Settings<'a> {
    pub content: &'a str,
    /// 一个模块的宽（二维码是边长），已经按打印机分辨率取整（[`printer_module`]）。
    pub module: f32,
    /// 一维码的条高。二维码不用。
    pub bar_height: f32,
    /// 一维码下面写不写可读文字。
    pub show_text: bool,
    /// Code 39 加模 43 校验位。
    pub check_digit: bool,
    pub bearer: Bearer,
    /// Data Matrix 只用正方形。
    pub square: bool,
    /// Data Matrix 按 GS1 应用标识符编码。
    pub gs1: bool,
    /// PDF417 的纠错级别 0–8；`None` 按内容多少自动选。
    pub security: Option<u8>,
}

impl<'a> Settings<'a> {
    pub fn new(content: &'a str, module: f32, bar_height: f32) -> Self {
        Self {
            content,
            module,
            bar_height,
            show_text: true,
            check_digit: false,
            bearer: Bearer::Frame,
            square: true,
            gs1: false,
            security: None,
        }
    }
}

/// 一根条（或者保护框的一边、二维码的一块），左上角在 `(x, y)`。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bar {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// 一段可读文字：`baseline` 是基线的 y；`x` 按 `align` 是中点、左端或右端（字体的实际宽度画的时候才知道）。
#[derive(Debug, Clone, PartialEq)]
pub struct Label {
    pub x: f32,
    pub baseline: f32,
    pub size: f32,
    pub align: Align,
    pub text: String,
}

/// 编好的条码。
#[derive(Debug, Clone, PartialEq)]
pub struct Drawing {
    /// 整个符号（含静区和可读文字）的宽和高。
    pub width: f32,
    pub height: f32,
    pub bars: Vec<Bar>,
    pub labels: Vec<Label>,
}

/// 编不出来：说明可以直接给用户看。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct BarcodeError(pub String);

/// 按组件的参数编码（《组件参数定义》4.6、4.7，参数已经通过 [`params::check`]）：`get` 同
/// [`params::check`]，`None` 按默认值；`content` 是占位符已经换好的内容。模块尺寸按打印机分辨率取整。
pub fn draw_component<'a>(
    symbology: Symbology,
    content: &str,
    get: impl Fn(&str) -> Option<Value<'a>>,
) -> Result<Drawing, BarcodeError> {
    let def = params::COMPONENTS
        .iter()
        .find(|def| def.kind == symbology.kind())
        .ok_or_else(|| BarcodeError(format!("{} 没有参数定义", symbology.name())))?;
    let number = |key: &str| match get(key) {
        Some(Value::Number(number)) => number,
        _ => def.number_default(key).unwrap_or_default(),
    };
    let text = |key: &str| match get(key) {
        Some(Value::Str(text)) => text,
        _ => def.text_default(key).unwrap_or_default(),
    };
    let flag = |key: &str| match get(key) {
        Some(Value::Bool(on)) => on,
        _ => def.bool_default(key).unwrap_or_default(),
    };
    let (module, bar_height) = if symbology.is_2d() {
        (number("size"), 0.0)
    } else {
        (number("extra.moduleWidth"), number("size"))
    };
    let module = printer_module(module, parse_dpi(text("extra.printerDpi")));
    let settings = Settings {
        show_text: flag("extra.showText"),
        check_digit: flag("extra.checkDigit"),
        bearer: Bearer::parse(text("extra.bearer")),
        square: text("extra.shape") != "any",
        gs1: flag("extra.gs1"),
        security: text("extra.pdf417Ec").parse().ok(),
        ..Settings::new(content, module as f32, bar_height as f32)
    };
    draw(symbology, &settings)
}

/// 按参数编码。
pub fn draw(symbology: Symbology, settings: &Settings<'_>) -> Result<Drawing, BarcodeError> {
    let mut options = Options::new(symbology.zint());
    options.output_options = consts::BARCODE_QUIET_ZONES;
    options.show_hrt = settings.show_text && !symbology.is_2d();
    let gs1_mode = consts::GS1_MODE | consts::GS1PARENS_MODE;
    let gs1 = match symbology {
        Symbology::Gs1128 => true,
        Symbology::DataMatrix => settings.gs1,
        _ => false,
    };
    match symbology {
        Symbology::Code39 if settings.check_digit => options.option_2 = 1,
        Symbology::Itf14 => {
            // 不要框时按 Zint 手册：框的种类写上、宽度给 0
            let (kind, width) = match settings.bearer {
                Bearer::Frame => (consts::BARCODE_BOX, 5),
                Bearer::TopBottom => (consts::BARCODE_BIND, 5),
                Bearer::None => (consts::BARCODE_BOX, 0),
            };
            options.output_options |= kind;
            options.border_width = width;
        }
        Symbology::DataMatrix => {
            if settings.square {
                options.option_3 = consts::DM_SQUARE;
            }
            if !settings.gs1 {
                options.input_mode = consts::UNICODE_MODE;
            }
        }
        Symbology::Pdf417 => {
            options.input_mode = consts::UNICODE_MODE;
            options.option_1 = settings.security.map_or(-1, i32::from);
        }
        _ => {}
    }
    if gs1 {
        options.input_mode = gs1_mode;
        // GS1 数据本身的校验位不对在 Zint 里只是警告，这里当成错误
        options.warn_level = consts::WARN_FAIL_ALL;
    }
    let module = settings.module;
    if !symbology.is_2d() && module > 0.0 {
        options.height = settings.bar_height / module;
    }
    let mut encoded = zint_sys::encode(&options, settings.content.as_bytes())
        .map_err(|error| BarcodeError(describe(symbology, gs1, &error)))?;
    if symbology == Symbology::Code39 {
        widen_code39(&mut encoded);
    }
    Ok(Drawing {
        width: encoded.width * module,
        height: encoded.height * module,
        bars: encoded
            .rects
            .iter()
            .map(|rect| Bar {
                x: rect.x * module,
                y: rect.y * module,
                width: rect.width * module,
                height: rect.height * module,
            })
            .collect(),
        labels: encoded
            .texts
            .into_iter()
            .map(|text| Label {
                x: text.x * module,
                baseline: text.y * module,
                size: text.size * module,
                align: text.align,
                text: text.text,
            })
            .collect(),
    })
}

/// Code 39 的宽条、宽空改成窄的 3 倍。Zint 画的是 2 倍；ISO/IEC 16388 要求模块小于 0.5 mm 时宽窄比至少 2.2，
/// 2 倍时 ZXing 也时读时不读。3 倍和 Zint 的 LOGMARS、ITF 一样，宽的还是整数个模块，按打印机的点取整后照样准。
/// 静区不变，可读文字按条的新宽度挪。
fn widen_code39(encoded: &mut Encoded) {
    let wide = |width: f32| if width > 1.5 { 3.0 } else { 1.0 };
    let mut bars: Vec<&mut zint_sys::Rect> = encoded.rects.iter_mut().collect();
    bars.sort_by(|a, b| a.x.total_cmp(&b.x));
    let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
        return;
    };
    let left = first.x;
    let old_right = last.x + last.width;
    let right_zone = encoded.width - old_right;
    let mut x = left;
    let mut old_end = left;
    for bar in bars {
        let gap = bar.x - old_end;
        if gap > 0.5 {
            x += wide(gap);
        }
        old_end = bar.x + bar.width;
        bar.x = x;
        bar.width = wide(bar.width);
        x += bar.width;
    }
    let stretch = (x - left) / (old_right - left);
    encoded.width = x + right_zone;
    for text in &mut encoded.texts {
        text.x = left + (text.x - left) * stretch;
    }
}

/// Zint 的错误换成中文说明。GS1 数据的错误按 Zint 2.16 的错误编号逐条换，别的按错误种类。
fn describe(symbology: Symbology, gs1: bool, error: &ZintError) -> String {
    let name = symbology.name();
    let (number, detail) = error
        .message
        .strip_prefix("Error ")
        .and_then(|rest| rest.split_once(": "))
        .map_or((0, ""), |(number, detail)| {
            (number.parse::<u32>().unwrap_or(0), detail)
        });
    if gs1 {
        // 说明里的应用标识符写在括号里，如 “AI (00) position 18: …”
        let ai = detail
            .find('(')
            .and_then(|start| {
                detail[start..]
                    .find(')')
                    .map(|end| &detail[start..=start + end])
            })
            .unwrap_or("");
        match number {
            250 | 251 | 262 | 263 => return "GS1 数据只能写可打印的 ASCII 字符".to_owned(),
            252 | 264 | 265 | 855 => {
                return "GS1 数据要以写在括号里的应用标识符开头，如 (00)".to_owned();
            }
            253 => return "应用标识符的括号没有配对".to_owned(),
            254 => return "应用标识符的括号里不能再有括号".to_owned(),
            255..=257 => return "应用标识符要是 2–4 位数字".to_owned(),
            258 => return "应用标识符后面要有数据".to_owned(),
            259 if !ai.is_empty() => return format!("应用标识符 {ai} 后面的数据长度不对"),
            260 if !ai.is_empty() => return format!("没有 {ai} 这个应用标识符"),
            261 if !ai.is_empty() => {
                if let Some(expected) = detail
                    .split_once("expected '")
                    .and_then(|(_, rest)| rest.chars().next())
                {
                    return format!("应用标识符 {ai} 的校验位应为 {expected}");
                }
                return format!("应用标识符 {ai} 后面的数据不对");
            }
            _ => {}
        }
    }
    if matches!(number, 205 | 228 | 778) {
        return "内容不能是空的".to_owned();
    }
    match error.code {
        consts::ZINT_ERROR_TOO_LONG => format!("内容太长，{name} 装不下"),
        consts::ZINT_ERROR_INVALID_CHECK => format!("{name} 的校验位不对"),
        consts::ZINT_ERROR_INVALID_DATA => format!("内容里有 {name} 不能编码的字符"),
        _ => format!("{name} 生成不了（Zint 错误 {number}）"),
    }
}

/// 按打印机分辨率把模块尺寸取整到整数个点（至少 1 个点），打出来每根条一样宽（方案 11.5）。`dpi` 为 `None` 时
/// 不取整。单位 pt。
pub fn printer_module(module: f64, dpi: Option<u32>) -> f64 {
    match dpi {
        Some(dpi) if dpi > 0 => {
            let dot = 72.0 / f64::from(dpi);
            (module / dot).round().max(1.0) * dot
        }
        _ => module,
    }
}

/// `extra.printerDpi` 的值：`203`、`300`、`600`，`none` 不取整。
pub fn parse_dpi(text: &str) -> Option<u32> {
    text.parse().ok()
}

/// GS1 模 10 校验位（《货代业务规则》第 1 节）：从右往左权重 3、1 交替。`digits` 是不含校验位的数字。
pub fn gs1_check_digit(digits: &str) -> u8 {
    let sum: u32 = digits
        .bytes()
        .rev()
        .enumerate()
        .map(|(index, byte)| {
            let digit = u32::from(byte.saturating_sub(b'0'));
            if index % 2 == 0 { digit * 3 } else { digit }
        })
        .sum();
    ((10 - sum % 10) % 10) as u8
}

/// EAN-13、UPC-A、ITF-14 的编号哪里不对。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GtinProblem {
    /// 位数不对或者不全是数字。
    Format,
    /// 校验位不对：应为 `expected`，改好的编号是 `corrected`。
    CheckDigit { expected: u8, corrected: String },
}

/// 检查 `length - 1` 位（不带校验位，Zint 会补）或 `length` 位（带校验位）的数字。
pub fn check_gtin(text: &str, length: usize) -> Result<(), GtinProblem> {
    if !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(GtinProblem::Format);
    }
    if text.len() + 1 == length {
        return Ok(());
    }
    if text.len() != length {
        return Err(GtinProblem::Format);
    }
    let (digits, given) = text.split_at(length - 1);
    let expected = gs1_check_digit(digits);
    if given.as_bytes()[0] - b'0' == expected {
        Ok(())
    } else {
        Err(GtinProblem::CheckDigit {
            expected,
            corrected: format!("{digits}{expected}"),
        })
    }
}

/// Code 39 能编的字符：数字、大写字母、`- . 空格 $ / + %`。
pub fn is_code39(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_ascii_uppercase() || "-. $/+%".contains(c))
}

/// GS1 数据的写法：一段或几段“括号里 2–4 位数字的应用标识符 + 数据”，数据是可打印的 ASCII、不含括号，
/// 如 `(00)123456789012345675`。哪些应用标识符、数据多长、校验位对不对由 Zint 查。
pub fn is_gs1(text: &str) -> bool {
    let mut rest = text;
    if rest.is_empty() {
        return false;
    }
    while !rest.is_empty() {
        let Some(after) = rest.strip_prefix('(') else {
            return false;
        };
        let Some((ai, tail)) = after.split_once(')') else {
            return false;
        };
        if !(2..=4).contains(&ai.len()) || !ai.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        let end = tail.find('(').unwrap_or(tail.len());
        let data = &tail[..end];
        if data.is_empty()
            || !data
                .bytes()
                .all(|byte| (b' '..=b'~').contains(&byte) && byte != b')')
        {
            return false;
        }
        rest = &tail[end..];
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const MM: f32 = 72.0 / 25.4;

    #[test]
    fn modules_snap_to_whole_printer_dots() {
        let mm = 72.0 / 25.4;
        // 0.33 mm 在 203 dpi 上是 2.64 个点，取 3 个点 = 0.375 mm
        let snapped = printer_module(0.33 * mm, Some(203)) / mm;
        assert!((snapped - 3.0 * 25.4 / 203.0).abs() < 1e-9);
        // 太细的至少 1 个点
        assert!((printer_module(0.01 * mm, Some(300)) - 72.0 / 300.0).abs() < 1e-9);
        assert_eq!(printer_module(0.33 * mm, None), 0.33 * mm);
        assert_eq!(parse_dpi("600"), Some(600));
        assert_eq!(parse_dpi("none"), None);
    }

    #[test]
    fn gtin_lengths_and_check_digits() {
        assert_eq!(gs1_check_digit("590123412345"), 7);
        assert_eq!(gs1_check_digit("03600029145"), 2);
        assert_eq!(check_gtin("590123412345", 13), Ok(()));
        assert_eq!(check_gtin("5901234123457", 13), Ok(()));
        assert_eq!(
            check_gtin("5901234123450", 13),
            Err(GtinProblem::CheckDigit {
                expected: 7,
                corrected: "5901234123457".to_owned()
            })
        );
        for bad in [
            "59012341234",
            "59012341234570",
            "5901234 23457",
            "",
            "590123412345A",
        ] {
            assert_eq!(check_gtin(bad, 13), Err(GtinProblem::Format), "{bad:?}");
        }
    }

    #[test]
    fn code39_and_gs1_spellings() {
        assert!(is_code39("MAG-0001 $/+%."));
        assert!(!is_code39("mag"));
        assert!(!is_code39("A*B"));
        assert!(!is_code39(""));
        assert!(is_gs1("(00)123456789012345675"));
        assert!(is_gs1("(01)09501101530003(17)261231(10)AB-12"));
        for bad in [
            "00123",
            "(0)1",
            "(00012)1",
            "(0A)1",
            "(00)",
            "(00)12(",
            "(00)1)2",
            "(00)提单",
        ] {
            assert!(!is_gs1(bad), "{bad:?}");
        }
    }

    fn settings(content: &str) -> Settings<'_> {
        Settings::new(content, 0.33 * MM, 20.0 * MM)
    }

    #[test]
    fn ean13_has_quiet_zones_and_digits_under_the_bars() {
        let drawing = draw(Symbology::Ean13, &settings("590123412345")).unwrap();
        // 95 个模块加左 11、右 7 个模块的静区
        assert!((drawing.width - 113.0 * 0.33 * MM).abs() < 0.01);
        assert!(drawing.height > 20.0 * MM);
        let digits: String = drawing.labels.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(digits, "5901234123457");
        let hidden = draw(
            Symbology::Ean13,
            &Settings {
                show_text: false,
                ..settings("590123412345")
            },
        )
        .unwrap();
        assert!(hidden.labels.is_empty());
        assert!(hidden.height < drawing.height);
    }

    #[test]
    fn code39_wide_elements_are_three_modules() {
        let module = 0.375 * MM;
        let drawing = draw(Symbology::Code39, &Settings::new("A", module, 10.0 * MM)).unwrap();
        // 起始符、A、终止符各 6 个窄的加 3 个宽的（15 个模块），中间 2 个字符间隔，两边各 10 个模块的静区
        assert!(
            (drawing.width - 67.0 * module).abs() < 0.01,
            "{}",
            drawing.width / module
        );
        let widths: Vec<f32> = drawing.bars.iter().map(|bar| bar.width / module).collect();
        assert!(
            widths
                .iter()
                .all(|w| (w - 1.0).abs() < 0.01 || (w - 3.0).abs() < 0.01)
        );
        assert!((drawing.labels[0].x - drawing.width / 2.0).abs() < 0.01);
        assert_eq!(drawing.labels[0].text, "*A*");
    }

    #[test]
    fn itf14_bearers() {
        let frame = draw(Symbology::Itf14, &settings("1540014128876")).unwrap();
        let none = draw(
            Symbology::Itf14,
            &Settings {
                bearer: Bearer::None,
                ..settings("1540014128876")
            },
        )
        .unwrap();
        let top_bottom = draw(
            Symbology::Itf14,
            &Settings {
                bearer: Bearer::TopBottom,
                ..settings("1540014128876")
            },
        )
        .unwrap();
        // 保护框每边 5 个模块：四周一圈的比上下两条的宽，上下两条的比没有的高
        assert!(frame.width > top_bottom.width);
        assert!(top_bottom.height > none.height);
        assert_eq!(frame.labels[0].text, "15400141288763");
    }

    #[test]
    fn gs1_errors_are_explained_in_chinese() {
        let error = |content| draw(Symbology::Gs1128, &settings(content)).unwrap_err().0;
        assert_eq!(
            error("(00)123456789012345670"),
            "应用标识符 (00) 的校验位应为 5"
        );
        assert_eq!(error("(00)12345"), "应用标识符 (00) 后面的数据长度不对");
        assert_eq!(error("(23)12345"), "没有 (23) 这个应用标识符");
        assert_eq!(
            error("00123"),
            "GS1 数据要以写在括号里的应用标识符开头，如 (00)"
        );
        assert_eq!(error(""), "内容不能是空的");
        let ok = draw(Symbology::Gs1128, &settings("(00)123456789012345675")).unwrap();
        assert_eq!(ok.labels[0].text, "(00)123456789012345675");
    }

    #[test]
    fn two_dimensional_codes() {
        let module = 0.5 * MM;
        let dm = draw(Symbology::DataMatrix, &Settings::new("ABC123", module, 0.0)).unwrap();
        // 6 个字要 12×12，加四周各 1 个模块的静区
        assert!(
            (dm.width - 14.0 * module).abs() < 0.01,
            "{}",
            dm.width / module
        );
        assert!((dm.height - dm.width).abs() < 0.01);
        assert!(dm.labels.is_empty());
        let long = "A".repeat(3000);
        assert_eq!(
            draw(Symbology::DataMatrix, &Settings::new(&long, module, 0.0))
                .unwrap_err()
                .0,
            "内容太长，Data Matrix 装不下"
        );
        let gs1 = Settings {
            gs1: true,
            ..Settings::new("(01)09501101530003", module, 0.0)
        };
        assert!(draw(Symbology::DataMatrix, &gs1).is_ok());
        let low = draw(
            Symbology::Pdf417,
            &Settings {
                security: Some(0),
                ..Settings::new("PDF417 提单", module, 0.0)
            },
        )
        .unwrap();
        let high = draw(
            Symbology::Pdf417,
            &Settings {
                security: Some(5),
                ..Settings::new("PDF417 提单", module, 0.0)
            },
        )
        .unwrap();
        assert!(high.width * high.height > low.width * low.height);
    }
}
