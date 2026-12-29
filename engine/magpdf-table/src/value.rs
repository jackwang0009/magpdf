//! 一格变成字的规矩（“按格子里的值，不按显示的样子”）。数字格式（千分位、百分比、补零）不管。

use crate::{CELL_MAX_CHARS, CellFlag};

/// 一格的字和要说的话。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Value {
    pub text: String,
    pub flag: Option<CellFlag>,
}

impl Value {
    fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            flag: None,
        }
    }

    /// 什么内容都没有（没有字，也没有要说的话）。
    pub fn is_empty(&self) -> bool {
        self.text.is_empty() && self.flag.is_none()
    }
}

/// 两头要去掉的空白：Unicode 的空白（含 U+00A0、U+3000），再加 U+FEFF、U+200B。
pub(crate) fn is_blank(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{FEFF}' | '\u{200B}')
}

/// 文字：去掉两头空白，里面的 `\r\n`、`\r` 变 `\n`，超过上限截短。
pub(crate) fn text(raw: &str) -> Value {
    let trimmed = raw.trim_matches(is_blank);
    let mut out = String::with_capacity(trimmed.len().min(CELL_MAX_CHARS * 4));
    let mut chars = trimmed.chars().peekable();
    let mut count = 0;
    let mut clipped = false;
    while let Some(mut c) = chars.next() {
        if count == CELL_MAX_CHARS {
            clipped = true;
            break;
        }
        if c == '\r' {
            chars.next_if_eq(&'\n');
            c = '\n';
        }
        out.push(c);
        count += 1;
    }
    Value {
        text: out,
        flag: clipped.then_some(CellFlag::Clipped),
    }
}

/// 列名：表头那一格的字，里面的换行和连着的空白并成一个空格。
pub(crate) fn header_name(text: &str) -> String {
    text.split(is_blank)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn boolean(value: bool) -> Value {
    Value::plain(if value { "TRUE" } else { "FALSE" })
}

/// 错误格：没有字，带着错误的写法。
pub(crate) fn error(code: &str) -> Value {
    Value {
        text: String::new(),
        flag: Some(CellFlag::Error(text(code).text)),
    }
}

/// 整数到这么大就超过 15 位有效数字了。
const EXACT_LIMIT: f64 = 1e15;

/// 数：整数写成整数；小数按 15 位有效数字四舍五入后写最短的（0.1+0.2 写 `0.3`）。
pub(crate) fn number(x: f64) -> Value {
    if !x.is_finite() {
        return error("#NUM!");
    }
    if x == 0.0 {
        return Value::plain("0"); // 负零也写 0
    }
    let integer = x.fract() == 0.0;
    if integer && x.abs() < EXACT_LIMIT {
        return Value::plain((x as i64).to_string());
    }
    Value {
        text: fifteen_digits(x),
        flag: integer.then_some(CellFlag::Imprecise),
    }
}

pub(crate) fn integer(i: i64) -> Value {
    if i.unsigned_abs() < EXACT_LIMIT as u64 {
        Value::plain(i.to_string())
    } else {
        number(i as f64)
    }
}

/// 按 15 位有效数字四舍五入后写最短的，不用科学计数法。`x` 是有限的非零数。
fn fifteen_digits(x: f64) -> String {
    // `{:.14e}` 按十进制精确舍入成 15 位有效数字：`d.dddddddddddddde-7`
    let scientific = format!("{:.14e}", x.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.trim_end_matches('0');

    let mut out = String::new();
    if x < 0.0 {
        out.push('-');
    }
    if exponent < 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n(
            '0',
            exponent.unsigned_abs() as usize - 1,
        ));
        out.push_str(digits);
    } else {
        let whole = exponent as usize + 1;
        if digits.len() <= whole {
            out.push_str(digits);
            out.extend(std::iter::repeat_n('0', whole - digits.len()));
        } else {
            out.push_str(&digits[..whole]);
            out.push('.');
            out.push_str(&digits[whole..]);
        }
    }
    out
}

/// 9999-12-31 在两套日期系统里的序列值。
const LAST_DAY_1900: f64 = 2_958_465.0;
const LAST_DAY_1904: f64 = 2_957_003.0;

/// 日期时间格式的数：`serial` 是 Excel 的序列值。小于 1 的只写时间；超出日期范围的（负数、9999 年以后）按数写。
pub(crate) fn datetime(serial: f64, date1904: bool) -> Value {
    if !serial.is_finite() {
        return error("#NUM!");
    }
    let last = if date1904 {
        LAST_DAY_1904
    } else {
        LAST_DAY_1900
    };
    if serial < 0.0 || serial >= last + 1.0 {
        return number(serial);
    }
    // 秒四舍五入到整秒（不然会写出 14:29:60）
    let total = (serial * 86_400.0).round() as i64;
    let time = clock(total.rem_euclid(86_400));
    if serial < 1.0 {
        return Value::plain(time);
    }
    let (year, month, day) = date_from_serial(total.div_euclid(86_400), date1904);
    let date = format!("{year:04}-{month:02}-{day:02}");
    if total.rem_euclid(86_400) == 0 {
        Value::plain(date)
    } else {
        Value::plain(format!("{date} {time}"))
    }
}

/// 一天里的第几秒写成 `14:30`，秒不是 0 时 `14:30:05`。
fn clock(seconds: i64) -> String {
    let (hour, minute, second) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if second == 0 {
        format!("{hour:02}:{minute:02}")
    } else {
        format!("{hour:02}:{minute:02}:{second:02}")
    }
}

/// 时长格式（`[h]:mm`）：按 `小时:分[:秒]` 写。
pub(crate) fn duration(days: f64) -> Value {
    if !days.is_finite() {
        return error("#NUM!");
    }
    if days.abs() > 1e9 {
        return number(days);
    }
    let total = (days.abs() * 86_400.0).round() as i64;
    let sign = if days < 0.0 && total > 0 { "-" } else { "" };
    let (hour, minute, second) = (total / 3600, total / 60 % 60, total % 60);
    if second == 0 {
        Value::plain(format!("{sign}{hour}:{minute:02}"))
    } else {
        Value::plain(format!("{sign}{hour}:{minute:02}:{second:02}"))
    }
}

/// Excel 的第几天换成年月日。1900 日期系统把 1900 年当闰年：第 60 天是并不存在的 1900-02-29。
fn date_from_serial(days: i64, date1904: bool) -> (i64, u32, u32) {
    if !date1904 && days == 60 {
        return (1900, 2, 29);
    }
    // 换成从 1970-01-01 起的天数
    let since_1970 = if date1904 {
        days - 24_107
    } else if days < 60 {
        days - 25_568
    } else {
        days - 25_569
    };
    civil_from_days(since_1970)
}

/// 1970-01-01 起第几天换成公历年月日（Howard Hinnant 的算法）。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * shifted_month + 2) / 5 + 1) as u32;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// [`civil_from_days`] 反过来。
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let shifted_month = i64::from(if month > 2 { month - 3 } else { month + 9 });
    let day_of_year = (153 * shifted_month + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// 按 ISO 8601 存的日期时间（`t="d"` 的格子）：照上面的样子写；认不出来就原样当文字。时区不管。
pub(crate) fn iso_datetime(raw: &str) -> Value {
    let trimmed = raw.trim_matches(is_blank);
    parse_iso(trimmed).unwrap_or_else(|| text(trimmed))
}

fn parse_iso(value: &str) -> Option<Value> {
    let number = |part: &str, len: usize| -> Option<u32> {
        (part.len() == len && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse().ok())
            .flatten()
    };
    let (date, time) = match value.split_once(['T', ' ']) {
        Some((date, time)) => (Some(date), Some(time)),
        None if value.contains(':') => (None, Some(value)),
        None => (Some(value), None),
    };

    let date = match date {
        None => None,
        Some(date) => {
            let mut parts = date.split('-');
            let year = number(parts.next()?, 4)?;
            let month = number(parts.next()?, 2)?;
            let day = number(parts.next()?, 2)?;
            if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
                return None;
            }
            Some((i64::from(year), month, day))
        }
    };

    let seconds = match time {
        None => 0,
        Some(time) => {
            let time = time.strip_suffix('Z').unwrap_or(time);
            let time = time
                .split_once(['+', '-'])
                .map_or(time, |(time, _zone)| time);
            let mut parts = time.split(':');
            let hour = number(parts.next()?, 2)?;
            let minute = number(parts.next()?, 2)?;
            let (second, round_up) = match parts.next() {
                None => (0, false),
                Some(part) => {
                    let (second, fraction) = part.split_once('.').unwrap_or((part, ""));
                    if !fraction.bytes().all(|b| b.is_ascii_digit()) {
                        return None;
                    }
                    (
                        number(second, 2)?,
                        fraction.as_bytes().first() >= Some(&b'5'),
                    )
                }
            };
            if parts.next().is_some() || hour > 23 || minute > 59 || second > 59 {
                return None;
            }
            i64::from(hour * 3600 + minute * 60 + second) + i64::from(round_up)
        }
    };

    Some(match date {
        None => Value::plain(clock(seconds % 86_400)),
        Some((year, month, day)) => {
            // 进位到第二天时连日期一起进
            let days = days_from_civil(year, month, day) + seconds / 86_400;
            let (year, month, day) = civil_from_days(days);
            let date = format!("{year:04}-{month:02}-{day:02}");
            if seconds % 86_400 == 0 {
                Value::plain(date)
            } else {
                Value::plain(format!("{date} {}", clock(seconds % 86_400)))
            }
        }
    })
}

/// 解析器按数字格式认日期，有两种认错的要改回数：中文 Excel、WPS 的“常规”写作 `G/通用格式`（字母 g 在日文
/// 格式里表示年号），和不带引号的单位（`0.0kg` 里的 g）。日期格式里不会有 `#`、`?`，`0` 只出现在秒的小数位。
pub(crate) fn is_number_format(code: &str) -> bool {
    // 去掉引号里的字、转义的字和方括号（颜色、语言、`[h]`），只看第一段
    let mut plain = String::new();
    let mut chars = code.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                chars.by_ref().find(|&c| c == '"');
            }
            '\\' | '_' | '*' => {
                chars.next();
            }
            '[' => {
                chars.by_ref().find(|&c| c == ']');
                plain.push(']');
            }
            ';' => break,
            c => plain.push(c.to_ascii_lowercase()),
        }
    }
    if ["g/通用格式", "g/標準", "g/표준", "general"]
        .iter()
        .any(|general| plain.contains(general))
        || plain.contains(['#', '?'])
    {
        return true;
    }
    plain.match_indices('0').any(|(at, _)| {
        // `ss.000`、`[ss].00` 是秒的小数位
        let before = plain[..at].trim_end_matches('0');
        !(before.ends_with("s.") || before.ends_with("]."))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(value: Value) -> String {
        assert_eq!(value.flag, None, "{}", value.text);
        value.text
    }

    #[test]
    fn integers_are_written_without_a_decimal_point_or_exponent() {
        assert_eq!(plain(number(12.0)), "12");
        assert_eq!(plain(number(-3.0)), "-3");
        assert_eq!(plain(number(-0.0)), "0");
        assert_eq!(plain(number(999_999_999_999_999.0)), "999999999999999");
        assert_eq!(plain(integer(-42)), "-42");
    }

    #[test]
    fn decimals_are_rounded_to_fifteen_digits_and_written_as_short_as_possible() {
        assert_eq!(plain(number(0.1 + 0.2)), "0.3");
        assert_eq!(plain(number(1234.5)), "1234.5");
        assert_eq!(plain(number(-1234.5678)), "-1234.5678");
        assert_eq!(plain(number(1e-7)), "0.0000001");
        assert_eq!(plain(number(0.000_123)), "0.000123");
        assert_eq!(plain(number(100.01)), "100.01");
        assert_eq!(plain(number(1.0 / 3.0)), "0.333333333333333");
        assert_eq!(plain(number(2.0 / 3.0)), "0.666666666666667");
        assert_eq!(plain(number(0.999_999_999_999_999_9)), "1");
        assert_eq!(plain(number(123_456_789_012.345_6)), "123456789012.346");
    }

    #[test]
    fn integers_past_fifteen_digits_are_padded_with_zeros_and_marked() {
        let value = number(1_234_567_890_123_456_789.0);
        assert_eq!(value.text, "1234567890123460000");
        assert_eq!(value.flag, Some(CellFlag::Imprecise));
        assert_eq!(
            integer(1_000_000_000_000_000).flag,
            Some(CellFlag::Imprecise)
        );
        assert_eq!(number(1e300).text.len(), 301);
    }

    #[test]
    fn non_finite_numbers_become_error_cells() {
        for x in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(number(x), error("#NUM!"));
            assert_eq!(datetime(x, false), error("#NUM!"));
            assert_eq!(duration(x), error("#NUM!"));
        }
    }

    #[test]
    fn dates_follow_the_1900_system_including_the_imaginary_leap_day() {
        let day = |serial: f64| plain(datetime(serial, false));
        assert_eq!(day(1.0), "1900-01-01");
        assert_eq!(day(59.0), "1900-02-28");
        assert_eq!(day(60.0), "1900-02-29");
        assert_eq!(day(61.0), "1900-03-01");
        assert_eq!(day(25_569.0), "1970-01-01");
        assert_eq!(day(44_197.0), "2021-01-01");
        assert_eq!(day(46_385.0), "2026-12-29");
        assert_eq!(day(2_958_465.0), "9999-12-31");
    }

    #[test]
    fn dates_follow_the_1904_system() {
        assert_eq!(plain(datetime(1.0, true)), "1904-01-02");
        assert_eq!(plain(datetime(46_385.0 - 1462.0, true)), "2026-12-29");
        assert_eq!(plain(datetime(2_957_003.0, true)), "9999-12-31");
    }

    #[test]
    fn times_are_written_with_seconds_only_when_needed() {
        let at = |serial: f64| plain(datetime(serial, false));
        let half_past_two = (14.0 * 3600.0 + 30.0 * 60.0) / 86_400.0;
        assert_eq!(at(46_385.0 + half_past_two), "2026-12-29 14:30");
        assert_eq!(
            at(46_385.0 + half_past_two + 5.0 / 86_400.0),
            "2026-12-29 14:30:05"
        );
        assert_eq!(at(half_past_two), "14:30");
        assert_eq!(at(half_past_two + 5.0 / 86_400.0), "14:30:05");
        assert_eq!(at(9.0 / 24.0 + 5.0 / 1440.0), "09:05");
        assert_eq!(at(0.0), "00:00");
        // 差一点点到整分：四舍五入，不写 14:29:60
        assert_eq!(
            at(46_385.0 + half_past_two - 0.4 / 86_400.0),
            "2026-12-29 14:30"
        );
        // 一天的最后半秒进到第二天
        assert_eq!(at(46_385.999_999_999), "2026-12-30");
        assert_eq!(at(0.999_999_999_9), "00:00");
    }

    #[test]
    fn serials_outside_the_date_range_are_written_as_numbers() {
        assert_eq!(plain(datetime(-1.5, false)), "-1.5");
        assert_eq!(plain(datetime(2_958_466.0, false)), "2958466");
    }

    #[test]
    fn durations_are_written_as_hours_and_minutes() {
        assert_eq!(plain(duration(1.5)), "36:00");
        assert_eq!(plain(duration(90.0 / 86_400.0)), "0:01:30");
        assert_eq!(plain(duration(-0.0625)), "-1:30");
        assert_eq!(plain(duration(0.0)), "0:00");
    }

    #[test]
    fn iso_dates_are_rewritten_and_anything_else_is_kept() {
        let iso = |raw: &str| plain(iso_datetime(raw));
        assert_eq!(iso("2026-12-29"), "2026-12-29");
        assert_eq!(iso("2026-12-29T00:00:00"), "2026-12-29");
        assert_eq!(iso("2026-12-29T14:30:00.000Z"), "2026-12-29 14:30");
        assert_eq!(iso("2026-12-29T14:30:05+08:00"), "2026-12-29 14:30:05");
        assert_eq!(iso("2026-12-31T23:59:59.7"), "2027-01-01");
        assert_eq!(iso("14:30"), "14:30");
        assert_eq!(iso("下午两点"), "下午两点");
        assert_eq!(iso("2026-13-01"), "2026-13-01");
    }

    #[test]
    fn text_is_trimmed_and_line_breaks_are_normalized() {
        let value = text("\u{3000}\u{00A0} \u{FEFF}PO\r\n号\r结束\u{200B}\t ");
        assert_eq!(plain(value), "PO\n号\n结束");
        assert!(text(" \u{3000}\r\n").is_empty());
        assert_eq!(header_name("PO\n号  \u{3000} 一"), "PO 号 一");
    }

    #[test]
    fn long_text_is_cut_and_marked() {
        let long = "长".repeat(CELL_MAX_CHARS + 1);
        let value = text(&long);
        assert_eq!(value.text.chars().count(), CELL_MAX_CHARS);
        assert_eq!(value.flag, Some(CellFlag::Clipped));
        // 正好到上限、后面只有空白的不算截短
        let exact = format!("{}   ", "a".repeat(CELL_MAX_CHARS));
        assert_eq!(plain(text(&exact)).len(), CELL_MAX_CHARS);
    }

    #[test]
    fn number_formats_mistaken_for_dates_are_recognized() {
        for code in [
            "G/通用格式",
            "G/通用格式\"件\"",
            "[DBNum1]G/通用格式",
            "0.0kg",
            "#,##0 g",
            "0 g",
            "?? g",
        ] {
            assert!(is_number_format(code), "{code}");
        }
        for code in [
            "yyyy-mm-dd",
            "m/d/yy h:mm",
            "yyyy\"年\"m\"月\"d\"日\"",
            "[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy",
            "h:mm:ss AM/PM",
            "mm:ss.000",
            "mmss.0",
            "[h]:mm:ss",
            "[ss].00",
            "[$-804]ge.m.d",
            "aaaa",
            "d-mmm;@",
        ] {
            assert!(!is_number_format(code), "{code}");
        }
    }
}
