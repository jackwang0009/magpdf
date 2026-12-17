use time::{Date, Month, OffsetDateTime};

use crate::component::ComponentProblem;

pub(crate) const DEFAULT_FORMAT: &str = "YYYY-MM-DD";

pub(crate) fn today() -> String {
    // Windows 上一定问得出当地时间；问不出时用 UTC 的日期
    let now = OffsetDateTime::now_local().unwrap_or_else(|_| OffsetDateTime::now_utc());
    let date = now.date();
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

/// 读 `YYYY-MM-DD`：正好这个样子、年份不是 0、日历上真有这一天才算。
fn parse(value: &str) -> Option<Date> {
    let bytes = value.as_bytes();
    let shaped = bytes.len() == 10
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return None;
    }
    let year: i32 = value.get(..4)?.parse().ok()?;
    let month: u8 = value.get(5..7)?.parse().ok()?;
    let day: u8 = value.get(8..)?.parse().ok()?;
    if year == 0 {
        return None;
    }
    Date::from_calendar_date(year, Month::try_from(month).ok()?, day).ok()
}

pub(crate) fn render(value: &str, format: &str) -> Result<String, ComponentProblem> {
    let date = parse(value).ok_or_else(|| ComponentProblem {
        key: "content",
        message: "请选择有效的日期".to_owned(),
    })?;
    let year = date.year();
    let month = u8::from(date.month());
    let day = date.day();
    let name = [
        "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
    ][usize::from(month) - 1];
    Ok(match format {
        DEFAULT_FORMAT => value.to_owned(),
        "MMM. DD, YYYY" => {
            let dot = if month == 5 { "" } else { "." };
            format!("{name}{dot} {day:02}, {year:04}")
        }
        "DD MMM YYYY" => format!("{day:02} {name} {year:04}"),
        "DD/MM/YYYY" => format!("{day:02}/{month:02}/{year:04}"),
        "MM/DD/YYYY" => format!("{month:02}/{day:02}/{year:04}"),
        "YYYY年M月D日" => format!("{year:04}年{month}月{day}日"),
        _ => {
            return Err(ComponentProblem {
                key: "dateFormat",
                message: "请选择有效的日期格式".to_owned(),
            });
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_use_calendar_dates_and_uppercase_month_names() {
        for (format, rendered) in [
            (DEFAULT_FORMAT, "2024-02-29"),
            ("MMM. DD, YYYY", "FEB. 29, 2024"),
            ("DD MMM YYYY", "29 FEB 2024"),
            ("DD/MM/YYYY", "29/02/2024"),
            ("MM/DD/YYYY", "02/29/2024"),
            ("YYYY年M月D日", "2024年2月29日"),
        ] {
            assert_eq!(render("2024-02-29", format).unwrap(), rendered);
        }
        assert_eq!(
            render("2026-05-06", "MMM. DD, YYYY").unwrap(),
            "MAY 06, 2026"
        );
        assert_eq!(render("0001-01-02", "DD/MM/YYYY").unwrap(), "02/01/0001");
        for value in [
            "2025-02-29",
            "1900-02-29",
            "2026-04-31",
            "0000-01-01",
            "2026-1-01",
            "2026-13-01",
            "2026-00-10",
            "2026-01-00",
            "+026-01-01",
            "2026/01/01",
            "２026-1-1",
            "",
        ] {
            assert_eq!(render(value, DEFAULT_FORMAT).unwrap_err().key, "content");
        }
        assert_eq!(
            render("2026-11-06", "unknown").unwrap_err().key,
            "dateFormat"
        );
    }
}
