//! 大写数量与金额（《货代业务规则》第 4 节）：英文数量、英文金额、人民币大写。
//!
//! 输入的数用字符串，不经过浮点数：整数部分最多 12 位，金额最多两位小数。

use serde::Serialize;

use crate::params::{AMOUNT_WORDS, ComponentDef, Value};

/// 整数部分的上限（12 位）。
pub const MAX_INTEGER: u64 = 999_999_999_999;

/// 币种：代码、英文金额里写的名称（一律复数）、有没有小数位。
#[derive(Debug, Serialize)]
pub struct Currency {
    pub code: &'static str,
    pub name: &'static str,
    pub cents: bool,
}

pub const CURRENCIES: &[Currency] = &[
    Currency {
        code: "USD",
        name: "U.S. DOLLARS",
        cents: true,
    },
    Currency {
        code: "EUR",
        name: "EUROS",
        cents: true,
    },
    Currency {
        code: "GBP",
        name: "POUNDS STERLING",
        cents: true,
    },
    Currency {
        code: "JPY",
        name: "JAPANESE YEN",
        cents: false,
    },
    Currency {
        code: "HKD",
        name: "HONG KONG DOLLARS",
        cents: true,
    },
    Currency {
        code: "CNY",
        name: "CHINESE YUAN",
        cents: true,
    },
];

/// 包装单位：复数、单数（数量为 1 时用）。
#[derive(Debug, Serialize)]
pub struct PackageUnit {
    pub plural: &'static str,
    pub singular: &'static str,
}

pub const PACKAGE_UNITS: &[PackageUnit] = &[
    PackageUnit {
        plural: "CARTONS",
        singular: "CARTON",
    },
    PackageUnit {
        plural: "PACKAGES",
        singular: "PACKAGE",
    },
    PackageUnit {
        plural: "PALLETS",
        singular: "PALLET",
    },
    PackageUnit {
        plural: "CASES",
        singular: "CASE",
    },
    PackageUnit {
        plural: "BAGS",
        singular: "BAG",
    },
    PackageUnit {
        plural: "ROLLS",
        singular: "ROLL",
    },
    PackageUnit {
        plural: "PIECES",
        singular: "PIECE",
    },
    PackageUnit {
        plural: "DRUMS",
        singular: "DRUM",
    },
    PackageUnit {
        plural: "CRATES",
        singular: "CRATE",
    },
];

pub fn currency(code: &str) -> Option<&'static Currency> {
    CURRENCIES.iter().find(|currency| currency.code == code)
}

/// 输入的数：整数部分和分（0–99）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Figure {
    pub integer: u64,
    pub cents: u8,
    /// 写了小数点。
    pub point: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FigureError {
    /// 不是数：有别的字符、没有整数部分、小数超过两位。
    NotNumber,
    /// 整数部分超过 12 位。
    TooLarge,
}

/// 千位分隔符（逗号）和空格去掉；整数部分至少一位数字，小数最多两位。
pub fn parse_figure(text: &str) -> Result<Figure, FigureError> {
    let compact: String = text.chars().filter(|c| !matches!(c, ',' | ' ')).collect();
    let (integer, fraction) = match compact.split_once('.') {
        Some((integer, fraction)) => (integer, Some(fraction)),
        None => (compact.as_str(), None),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    if !digits(integer) || fraction.is_some_and(|part| !digits(part) || part.len() > 2) {
        return Err(FigureError::NotNumber);
    }
    let significant = integer.trim_start_matches('0');
    if significant.len() > 12 {
        return Err(FigureError::TooLarge);
    }
    let integer = if significant.is_empty() {
        0
    } else {
        significant.parse().map_err(|_| FigureError::TooLarge)?
    };
    let cents = match fraction {
        Some(part) if part.len() == 1 => (part.as_bytes()[0] - b'0') * 10,
        Some(part) => (part.as_bytes()[0] - b'0') * 10 + (part.as_bytes()[1] - b'0'),
        None => 0,
    };
    Ok(Figure {
        integer,
        cents,
        point: fraction.is_some(),
    })
}

/// 英文的写法：21–99 之间加不加连字符，用不用英式的 AND。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnglishStyle {
    pub hyphen: bool,
    pub british_and: bool,
}

const ONES: [&str; 20] = [
    "ZERO",
    "ONE",
    "TWO",
    "THREE",
    "FOUR",
    "FIVE",
    "SIX",
    "SEVEN",
    "EIGHT",
    "NINE",
    "TEN",
    "ELEVEN",
    "TWELVE",
    "THIRTEEN",
    "FOURTEEN",
    "FIFTEEN",
    "SIXTEEN",
    "SEVENTEEN",
    "EIGHTEEN",
    "NINETEEN",
];

const TENS: [&str; 10] = [
    "", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY",
];

fn below_hundred(n: u64, style: EnglishStyle) -> String {
    if n < 20 {
        return ONES[n as usize].to_owned();
    }
    let tens = TENS[(n / 10) as usize];
    match n % 10 {
        0 => tens.to_owned(),
        ones => {
            let joint = if style.hyphen { "-" } else { " " };
            format!("{tens}{joint}{}", ONES[ones as usize])
        }
    }
}

/// 1–999。英式写法在百位后面加 AND：ONE HUNDRED AND FIVE。
fn below_thousand(n: u64, style: EnglishStyle, words: &mut Vec<String>) {
    let (hundreds, rest) = (n / 100, n % 100);
    if hundreds > 0 {
        words.push(format!("{} HUNDRED", ONES[hundreds as usize]));
        if rest > 0 && style.british_and {
            words.push("AND".to_owned());
        }
    }
    if rest > 0 {
        words.push(below_hundred(rest, style));
    }
}

/// 整数的英文写法，0 是 ZERO。英式写法里最后一组不到 100、前面还有千以上的组时也加 AND：
/// ONE THOUSAND AND FIVE。
pub fn english_integer(n: u64, style: EnglishStyle) -> String {
    if n == 0 {
        return ONES[0].to_owned();
    }
    let mut words = Vec::new();
    for (scale, name) in [
        (1_000_000_000, "BILLION"),
        (1_000_000, "MILLION"),
        (1_000, "THOUSAND"),
    ] {
        let group = n / scale % 1000;
        if group > 0 {
            below_thousand(group, style, &mut words);
            words.push(name.to_owned());
        }
    }
    let rest = n % 1000;
    if rest > 0 {
        if style.british_and && n >= 1000 && rest < 100 {
            words.push("AND".to_owned());
        }
        below_thousand(rest, style, &mut words);
    }
    words.join(" ")
}

/// 带千位分隔符的数字：1,200。
pub fn group_thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// 英文金额：`SAY U.S. DOLLARS ONE THOUSAND … AND CENTS FIFTY-SIX ONLY.`；分为 0 时不写分的部分。
/// `fraction` 时分写成 `AND 56/100`。
pub fn english_amount(
    figure: Figure,
    currency_name: &str,
    style: EnglishStyle,
    fraction: bool,
    say_total: bool,
) -> String {
    let mut out = format!(
        "{} {currency_name} {}",
        opening(say_total),
        english_integer(figure.integer, style)
    );
    if figure.cents > 0 {
        if fraction {
            out.push_str(&format!(" AND {:02}/100", figure.cents));
        } else {
            out.push_str(&format!(
                " AND CENTS {}",
                below_hundred(u64::from(figure.cents), style)
            ));
        }
    }
    out.push_str(" ONLY.");
    out
}

/// 英文数量：`SAY TOTAL TWENTY (20) CARTONS ONLY.`。`unit` 已经按数量选好单复数。
pub fn english_quantity(
    n: u64,
    unit: &str,
    show_figure: bool,
    style: EnglishStyle,
    say_total: bool,
) -> String {
    let mut out = format!("{} {}", opening(say_total), english_integer(n, style));
    if show_figure {
        out.push_str(&format!(" ({})", group_thousands(n)));
    }
    let unit = unit.trim();
    if !unit.is_empty() {
        out.push(' ');
        out.push_str(unit);
    }
    out.push_str(" ONLY.");
    out
}

fn opening(say_total: bool) -> &'static str {
    if say_total { "SAY TOTAL" } else { "SAY" }
}

const CNY_DIGITS: [char; 10] = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
const CNY_UNITS: [&str; 4] = ["", "拾", "佰", "仟"];
const CNY_GROUPS: [&str; 3] = ["", "万", "亿"];

/// 整数部分的大写（大于 0）。两个非零数字之间有 0 时写一个“零”，万位、亿位是 0 时也写。
fn cny_integer(n: u64) -> String {
    let digits: Vec<usize> = n
        .to_string()
        .bytes()
        .map(|b| usize::from(b - b'0'))
        .collect();
    let mut out = String::new();
    let mut zero = false;
    let mut group_used = false;
    for (index, &digit) in digits.iter().enumerate() {
        let power = digits.len() - 1 - index;
        if digit == 0 {
            zero = true;
        } else {
            if zero && !out.is_empty() {
                out.push('零');
            }
            zero = false;
            out.push(CNY_DIGITS[digit]);
            out.push_str(CNY_UNITS[power % 4]);
            group_used = true;
        }
        if power.is_multiple_of(4) && power > 0 {
            if group_used {
                out.push_str(CNY_GROUPS[power / 4]);
            }
            group_used = false;
        }
    }
    out
}

/// 人民币大写（《货代业务规则》4.1）。`ending` 是“整”或“正”。
pub fn cny_amount(figure: Figure, prefix: bool, ending: &str) -> String {
    let mut out = String::from(if prefix { "人民币" } else { "" });
    let (jiao, fen) = (
        usize::from(figure.cents / 10),
        usize::from(figure.cents % 10),
    );
    if figure.integer == 0 && figure.cents == 0 {
        out.push_str("零元");
        out.push_str(ending);
        return out;
    }
    if figure.integer > 0 {
        out.push_str(&cny_integer(figure.integer));
        out.push('元');
    }
    if figure.cents == 0 {
        out.push_str(ending);
        return out;
    }
    // 元位是 0 而角位不是 0，或者角位是 0 而分位不是 0：“元”后写“零”
    if figure.integer > 0 && (jiao == 0 || figure.integer.is_multiple_of(10)) {
        out.push('零');
    }
    if jiao > 0 {
        out.push(CNY_DIGITS[jiao]);
        out.push('角');
    }
    if fen > 0 {
        out.push(CNY_DIGITS[fen]);
        out.push('分');
    }
    out
}

/// 按参数写出来。`get` 同 [`crate::params::check`]，没给的按默认值；参数要先通过检查，不然是 `None`。
pub fn compose<'a>(content: &str, get: impl Fn(&str) -> Option<Value<'a>>) -> Option<String> {
    let def: &ComponentDef = &AMOUNT_WORDS;
    let text = |key: &str| match get(key) {
        Some(Value::Str(text)) => Some(text.to_owned()),
        Some(_) => None,
        None => def.text_default(key).map(str::to_owned),
    };
    let flag = |key: &str| match get(key) {
        Some(Value::Bool(flag)) => Some(flag),
        Some(_) => None,
        None => def.bool_default(key),
    };
    let figure = parse_figure(content).ok()?;
    let mode = text("extra.mode")?;
    if mode == "amountCny" {
        return Some(cny_amount(
            figure,
            flag("extra.cnyPrefix")?,
            &text("extra.cnyEnding")?,
        ));
    }
    let style = EnglishStyle {
        hyphen: flag("extra.hyphen")?,
        british_and: flag("extra.britishAnd")?,
    };
    let say_total = match text("extra.opening")?.as_str() {
        "say" => false,
        "sayTotal" => true,
        _ => mode == "qtyEn",
    };
    if mode == "qtyEn" {
        if figure.point || figure.integer == 0 {
            return None;
        }
        let unit = match text("extra.unit")?.as_str() {
            "custom" => text("extra.customUnit")?,
            chosen => {
                let unit = PACKAGE_UNITS.iter().find(|unit| unit.plural == chosen)?;
                (if figure.integer == 1 {
                    unit.singular
                } else {
                    unit.plural
                })
                .to_owned()
            }
        };
        return Some(english_quantity(
            figure.integer,
            &unit,
            flag("extra.showFigure")?,
            style,
            say_total,
        ));
    }
    let currency = currency(&text("extra.currency")?)?;
    if !currency.cents && figure.cents > 0 {
        return None;
    }
    Some(english_amount(
        figure,
        currency.name,
        style,
        text("extra.centsStyle")? == "fraction",
        say_total,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const US: EnglishStyle = EnglishStyle {
        hyphen: true,
        british_and: false,
    };
    const UK: EnglishStyle = EnglishStyle {
        hyphen: true,
        british_and: true,
    };

    fn figure(text: &str) -> Figure {
        parse_figure(text).unwrap()
    }

    #[test]
    fn figures_are_read_without_floating_point() {
        assert_eq!(
            figure("1,234.56"),
            Figure {
                integer: 1234,
                cents: 56,
                point: true
            }
        );
        assert_eq!(figure(" 0.5 ").cents, 50);
        assert_eq!(figure("007").integer, 7);
        assert_eq!(figure("999,999,999,999.99").integer, MAX_INTEGER);
        assert_eq!(parse_figure("1000000000000"), Err(FigureError::TooLarge));
        for bad in ["", ".5", "1.234", "1e3", "-5", "12.", "１２", "1.2.3"] {
            assert_eq!(parse_figure(bad), Err(FigureError::NotNumber), "{bad}");
        }
    }

    /// 《货代业务规则》4.1 的表。
    #[test]
    fn renminbi_in_capitals() {
        for (input, expected) in [
            ("0.05", "人民币伍分"),
            ("0.50", "人民币伍角"),
            ("10.00", "人民币壹拾元整"),
            ("325.04", "人民币叁佰贰拾伍元零肆分"),
            ("1,015.00", "人民币壹仟零壹拾伍元整"),
            ("1,409.50", "人民币壹仟肆佰零玖元伍角"),
            ("1,680.32", "人民币壹仟陆佰捌拾元零叁角贰分"),
            ("6,007.14", "人民币陆仟零柒元壹角肆分"),
            ("16,409.02", "人民币壹万陆仟肆佰零玖元零贰分"),
            ("107,000.53", "人民币壹拾万零柒仟元零伍角叁分"),
            ("150,000.00", "人民币壹拾伍万元整"),
            ("20,000,100.00", "人民币贰仟万零壹佰元整"),
            ("100,010,000.00", "人民币壹亿零壹万元整"),
            ("0", "人民币零元整"),
            ("110", "人民币壹佰壹拾元整"),
            (
                "999,999,999,999.99",
                "人民币玖仟玖佰玖拾玖亿玖仟玖佰玖拾玖万玖仟玖佰玖拾玖元玖角玖分",
            ),
        ] {
            assert_eq!(cny_amount(figure(input), true, "整"), expected, "{input}");
        }
        assert_eq!(cny_amount(figure("100"), false, "正"), "壹佰元正");
    }

    /// 《货代业务规则》4.2 的表。
    #[test]
    fn amounts_in_english() {
        let usd = "U.S. DOLLARS";
        assert_eq!(
            english_amount(figure("1,234.56"), usd, US, false, false),
            "SAY U.S. DOLLARS ONE THOUSAND TWO HUNDRED THIRTY-FOUR AND CENTS FIFTY-SIX ONLY."
        );
        assert_eq!(
            english_amount(figure("1,234.56"), usd, US, true, false),
            "SAY U.S. DOLLARS ONE THOUSAND TWO HUNDRED THIRTY-FOUR AND 56/100 ONLY."
        );
        assert_eq!(
            english_amount(figure("1,234.00"), usd, UK, false, false),
            "SAY U.S. DOLLARS ONE THOUSAND TWO HUNDRED AND THIRTY-FOUR ONLY."
        );
        assert_eq!(
            english_amount(figure("1,234,567.00"), "EUROS", US, false, false),
            "SAY EUROS ONE MILLION TWO HUNDRED THIRTY-FOUR THOUSAND FIVE HUNDRED SIXTY-SEVEN ONLY."
        );
        assert_eq!(
            english_amount(figure("0.56"), usd, US, false, false),
            "SAY U.S. DOLLARS ZERO AND CENTS FIFTY-SIX ONLY."
        );
        assert_eq!(
            english_amount(figure("12.05"), usd, US, true, true),
            "SAY TOTAL U.S. DOLLARS TWELVE AND 05/100 ONLY."
        );
        let plain = EnglishStyle {
            hyphen: false,
            british_and: false,
        };
        assert_eq!(english_integer(34, plain), "THIRTY FOUR");
        assert_eq!(english_integer(1005, UK), "ONE THOUSAND AND FIVE");
        assert_eq!(english_integer(1_000_000, UK), "ONE MILLION");
        assert_eq!(
            english_integer(MAX_INTEGER, US),
            "NINE HUNDRED NINETY-NINE BILLION NINE HUNDRED NINETY-NINE MILLION \
             NINE HUNDRED NINETY-NINE THOUSAND NINE HUNDRED NINETY-NINE"
        );
    }

    /// 《货代业务规则》4.3 的表。
    #[test]
    fn quantities_in_english() {
        assert_eq!(
            english_quantity(20, "CARTONS", true, US, true),
            "SAY TOTAL TWENTY (20) CARTONS ONLY."
        );
        assert_eq!(
            english_quantity(1_200, "CARTONS", true, US, true),
            "SAY TOTAL ONE THOUSAND TWO HUNDRED (1,200) CARTONS ONLY."
        );
        assert_eq!(
            english_quantity(105, "PACKAGES", true, UK, true),
            "SAY TOTAL ONE HUNDRED AND FIVE (105) PACKAGES ONLY."
        );
        assert_eq!(group_thousands(1_234_567), "1,234,567");
        assert_eq!(group_thousands(999), "999");
    }

    #[test]
    fn composed_from_parameters_with_defaults() {
        let given = |pairs: &'static [(&'static str, Value<'static>)]| {
            move |key: &str| {
                pairs
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| *value)
            }
        };
        assert_eq!(
            compose("1", given(&[])).as_deref(),
            Some("SAY TOTAL ONE (1) CARTON ONLY.")
        );
        assert_eq!(
            compose(
                "3",
                given(&[
                    ("extra.unit", Value::Str("custom")),
                    ("extra.customUnit", Value::Str("SKIDS")),
                    ("extra.showFigure", Value::Bool(false)),
                    ("extra.opening", Value::Str("say")),
                ])
            )
            .as_deref(),
            Some("SAY THREE SKIDS ONLY.")
        );
        assert_eq!(
            compose("1,234.5", given(&[("extra.mode", Value::Str("amountEn"))])).as_deref(),
            Some("SAY U.S. DOLLARS ONE THOUSAND TWO HUNDRED THIRTY-FOUR AND CENTS FIFTY ONLY.")
        );
        assert_eq!(
            compose(
                "16409.02",
                given(&[("extra.mode", Value::Str("amountCny"))])
            )
            .as_deref(),
            Some("人民币壹万陆仟肆佰零玖元零贰分")
        );
        let yen = given(&[
            ("extra.mode", Value::Str("amountEn")),
            ("extra.currency", Value::Str("JPY")),
        ]);
        assert_eq!(compose("100.5", yen), None);
        assert_eq!(
            compose("100.00", yen).as_deref(),
            Some("SAY JAPANESE YEN ONE HUNDRED ONLY.")
        );
        assert_eq!(compose("2.5", given(&[])), None, "数量不能有小数");
    }
}
