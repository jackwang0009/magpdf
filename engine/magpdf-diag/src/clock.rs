//! 日志、诊断包里用的时间：当地时间，按固定的样子写。

use time::OffsetDateTime;

/// 现在的当地时间。问不出当地时区时（Windows 上不会）用 UTC，日志照样能写。
pub(crate) fn now() -> OffsetDateTime {
    OffsetDateTime::now_local().unwrap_or_else(|_| OffsetDateTime::now_utc())
}

/// `2026-12-17 10:30`
pub(crate) fn minutes(at: OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute()
    )
}

/// `2026-12-17 10:30:05.123`
pub(crate) fn millis(at: OffsetDateTime) -> String {
    format!("{}:{:02}.{:03}", minutes(at), at.second(), at.millisecond())
}

/// 文件名里的年月日-时分：`20261217-1030`
pub(crate) fn file_minutes(at: OffsetDateTime) -> String {
    format!(
        "{:04}{:02}{:02}-{:02}{:02}",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute()
    )
}

/// 文件名里的年月日-时分秒：`20261217-103005`
pub(crate) fn file_seconds(at: OffsetDateTime) -> String {
    format!("{}{:02}", file_minutes(at), at.second())
}

/// `tracing` 的时间戳的样子（UTC）：`2026-12-17T02:30:05.123456Z`。`at` 要是 UTC 时间。
pub(crate) fn tracing_stamp(at: OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:06}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.microsecond()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_field_is_padded() {
        // 2001-02-03 04:05:06.007008 UTC
        let at = OffsetDateTime::from_unix_timestamp_nanos(981_173_106_007_008_000).unwrap();
        assert_eq!(minutes(at), "2001-02-03 04:05");
        assert_eq!(millis(at), "2001-02-03 04:05:06.007");
        assert_eq!(file_minutes(at), "20010203-0405");
        assert_eq!(file_seconds(at), "20010203-040506");
        assert_eq!(tracing_stamp(at), "2001-02-03T04:05:06.007008Z");
    }

    /// 当地时间和系统自己说的一样（`GetLocalTime`），不是悄悄退成了 UTC。
    #[cfg(windows)]
    #[test]
    fn now_is_the_local_time_windows_reports() {
        // SAFETY: 没有参数的查询。
        let system = || unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
        // 两次取时间之间可能正好跨过一分钟，多试几次
        let same = (0..5).any(|_| {
            let (ours, theirs) = (now(), system());
            (
                ours.year(),
                u16::from(u8::from(ours.month())),
                u16::from(ours.day()),
                u16::from(ours.hour()),
                u16::from(ours.minute()),
            ) == (
                i32::from(theirs.wYear),
                theirs.wMonth,
                theirs.wDay,
                theirs.wHour,
                theirs.wMinute,
            )
        });
        assert!(same, "和系统的当地时间对不上");
    }
}
