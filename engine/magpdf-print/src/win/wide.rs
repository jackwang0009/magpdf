//! UTF-16 字符串的互转。

use windows::core::PWSTR;

/// 转成以 NUL 结尾的 UTF-16，交给 Win32 的 `W` 系列函数。
pub(super) fn to_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 读到第一个 NUL 为止（没有 NUL 就读完整个数组）。
pub(super) fn from_wide(buffer: &[u16]) -> String {
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..end])
}

/// 读一个以 NUL 结尾的 UTF-16 字符串；空指针当空字符串。
///
/// # Safety
/// `text` 必须是空指针，或者指向以 NUL 结尾、在本次调用期间有效的 UTF-16 字符串。
pub(super) unsafe fn from_pwstr(text: PWSTR) -> String {
    if text.is_null() {
        return String::new();
    }
    // SAFETY: 调用方保证 text 指向以 NUL 结尾的有效字符串；这里只读到 NUL 为止。
    let slice = unsafe { text.as_wide() };
    String::from_utf16_lossy(slice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wide_strings_round_trip() {
        let wide = to_wide("标签机 A");
        assert_eq!(wide.last(), Some(&0));
        assert_eq!(from_wide(&wide), "标签机 A");
    }

    #[test]
    fn from_wide_stops_at_the_first_nul() {
        assert_eq!(from_wide(&[0x41, 0x42, 0, 0x43]), "AB");
        assert_eq!(from_wide(&[0x41, 0x42]), "AB");
        assert_eq!(from_wide(&[]), "");
    }

    #[test]
    fn null_pwstr_is_an_empty_string() {
        // SAFETY: 空指针是允许的。
        let text = unsafe { from_pwstr(PWSTR::null()) };
        assert_eq!(text, "");
    }
}
